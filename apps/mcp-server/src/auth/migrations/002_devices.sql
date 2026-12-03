-- A bootstrap has no owner until an authenticated parent approves an exact
-- child and device. A terminal bootstrap cannot be used to switch children.
CREATE TABLE kidbot.activation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','awaiting_confirmation','consumed','cancelled','expired')),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  bootstrap_digest bytea UNIQUE CHECK (octet_length(bootstrap_digest) = 32),
  code_digest bytea UNIQUE CHECK (octet_length(code_digest) = 32),
  confirmation_digest bytea UNIQUE CHECK (octet_length(confirmation_digest) = 32),
  platform text NOT NULL CHECK (platform IN ('computer','tablet','phone','other')),
  phrase_color smallint NOT NULL CHECK (phrase_color BETWEEN 0 AND 7),
  phrase_animal smallint NOT NULL CHECK (phrase_animal BETWEEN 0 AND 7),
  created_at_ms bigint NOT NULL CHECK (created_at_ms >= 0),
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms > created_at_ms),
  parent_id uuid,
  child_id uuid,
  review_id uuid,
  parent_session_id uuid,
  shared_handoff boolean,
  approved_at_ms bigint,
  account_epoch bigint,
  child_epoch bigint,
  core_consent_epoch bigint,
  receipt_id uuid,
  UNIQUE (parent_id,child_id,id,device_id),
  FOREIGN KEY (parent_id,child_id) REFERENCES kidbot.child_profile(parent_id,id) MATCH FULL,
  FOREIGN KEY (parent_id,parent_session_id) REFERENCES kidbot.parent_session(parent_id,id) MATCH FULL,
  CHECK (
    (parent_id IS NULL AND child_id IS NULL AND review_id IS NULL AND parent_session_id IS NULL
      AND shared_handoff IS NULL AND approved_at_ms IS NULL AND account_epoch IS NULL
      AND child_epoch IS NULL AND core_consent_epoch IS NULL AND receipt_id IS NULL)
    OR
    (parent_id IS NOT NULL AND child_id IS NOT NULL AND review_id IS NOT NULL
      AND parent_session_id IS NOT NULL AND shared_handoff IS NOT NULL AND receipt_id IS NOT NULL
      AND approved_at_ms IS NOT NULL AND approved_at_ms >= created_at_ms AND approved_at_ms < expires_at_ms
      AND account_epoch IS NOT NULL AND account_epoch >= 0 AND child_epoch IS NOT NULL AND child_epoch >= 0
      AND core_consent_epoch IS NOT NULL AND core_consent_epoch >= 0)
  ),
  CHECK (state <> 'pending' OR parent_id IS NULL),
  CHECK (state NOT IN ('awaiting_confirmation','consumed') OR parent_id IS NOT NULL),
  CHECK ((state IN ('pending','awaiting_confirmation')) = (bootstrap_digest IS NOT NULL)),
  CHECK ((state IN ('pending','awaiting_confirmation')) = (code_digest IS NOT NULL)),
  CHECK ((state = 'awaiting_confirmation') = (confirmation_digest IS NOT NULL))
);

CREATE TABLE kidbot.activation_review (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  activation_id uuid NOT NULL REFERENCES kidbot.activation(id),
  activation_version bigint NOT NULL CHECK (activation_version > 0),
  parent_id uuid NOT NULL,
  parent_session_id uuid NOT NULL,
  created_at_ms bigint NOT NULL CHECK (created_at_ms >= 0),
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms > created_at_ms),
  UNIQUE (activation_id,parent_id,parent_session_id,id),
  FOREIGN KEY (parent_id,parent_session_id) REFERENCES kidbot.parent_session(parent_id,id)
);

ALTER TABLE kidbot.activation ADD FOREIGN KEY (id,parent_id,parent_session_id,review_id)
  REFERENCES kidbot.activation_review(activation_id,parent_id,parent_session_id,id);

-- Written by the parent logout transaction for this exact approved review.
-- Ordinary session expiry does not count as a server-side handoff.
CREATE TABLE kidbot.activation_handoff (
  activation_id uuid PRIMARY KEY,
  parent_id uuid NOT NULL,
  parent_session_id uuid NOT NULL,
  review_id uuid NOT NULL,
  logged_out_at_ms bigint NOT NULL CHECK (logged_out_at_ms >= 0),
  FOREIGN KEY (activation_id,parent_id,parent_session_id,review_id)
    REFERENCES kidbot.activation_review(activation_id,parent_id,parent_session_id,id)
);
CREATE TRIGGER immutable_activation_review BEFORE UPDATE ON kidbot.activation_review
  FOR EACH ROW EXECUTE FUNCTION kidbot.immutable_row();
CREATE TRIGGER immutable_activation_handoff BEFORE UPDATE ON kidbot.activation_handoff
  FOR EACH ROW EXECUTE FUNCTION kidbot.immutable_row();

CREATE FUNCTION kidbot.guard_activation_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state='awaiting_confirmation' AND NEW.shared_handoff IS FALSE AND EXISTS (
    SELECT 1 FROM kidbot.parent_session WHERE id=NEW.parent_session_id
      AND parent_id=NEW.parent_id AND shared_device
  ) THEN
    RAISE EXCEPTION 'shared session requires logout handoff' USING ERRCODE='23514';
  END IF;
  IF ROW(NEW.id,NEW.device_id,NEW.platform,NEW.phrase_color,NEW.phrase_animal,NEW.created_at_ms,NEW.expires_at_ms)
       IS DISTINCT FROM
     ROW(OLD.id,OLD.device_id,OLD.platform,OLD.phrase_color,OLD.phrase_animal,OLD.created_at_ms,OLD.expires_at_ms)
    OR NEW.version <> OLD.version + 1
    OR NOT ((OLD.state='pending' AND NEW.state IN ('awaiting_confirmation','cancelled','expired'))
         OR (OLD.state='awaiting_confirmation' AND NEW.state IN ('consumed','cancelled','expired')))
    OR (NEW.state='awaiting_confirmation' AND ROW(NEW.bootstrap_digest,NEW.code_digest)
         IS DISTINCT FROM ROW(OLD.bootstrap_digest,OLD.code_digest))
    OR (OLD.review_id IS NOT NULL AND
        ROW(NEW.parent_id,NEW.child_id,NEW.review_id,NEW.parent_session_id,NEW.shared_handoff,NEW.approved_at_ms,
            NEW.account_epoch,NEW.child_epoch,NEW.core_consent_epoch,NEW.receipt_id)
        IS DISTINCT FROM
        ROW(OLD.parent_id,OLD.child_id,OLD.review_id,OLD.parent_session_id,OLD.shared_handoff,OLD.approved_at_ms,
            OLD.account_epoch,OLD.child_epoch,OLD.core_consent_epoch,OLD.receipt_id)) THEN
    RAISE EXCEPTION 'invalid activation transition' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER validate_activation_update BEFORE UPDATE ON kidbot.activation
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_activation_update();

CREATE TABLE kidbot.device_grant (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL,
  child_id uuid NOT NULL,
  activation_id uuid NOT NULL UNIQUE,
  device_id uuid NOT NULL UNIQUE,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','revoked')),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  security_epoch bigint NOT NULL DEFAULT 1 CHECK (security_epoch > 0),
  account_epoch bigint NOT NULL CHECK (account_epoch >= 0),
  child_epoch bigint NOT NULL CHECK (child_epoch >= 0),
  core_consent_epoch bigint NOT NULL CHECK (core_consent_epoch >= 0),
  credential_digest bytea NOT NULL UNIQUE CHECK (octet_length(credential_digest) = 32),
  issued_at_ms bigint NOT NULL CHECK (issued_at_ms >= 0),
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms > issued_at_ms),
  last_foreground_at_ms bigint NOT NULL CHECK (last_foreground_at_ms >= issued_at_ms),
  inactivity_expires_at_ms bigint NOT NULL CHECK (inactivity_expires_at_ms > last_foreground_at_ms
    AND inactivity_expires_at_ms <= expires_at_ms),
  revoked_at_ms bigint CHECK (revoked_at_ms >= issued_at_ms),
  CHECK ((state='revoked') = (revoked_at_ms IS NOT NULL)),
  UNIQUE (parent_id,child_id,id),
  FOREIGN KEY (parent_id,child_id,activation_id,device_id)
    REFERENCES kidbot.activation(parent_id,child_id,id,device_id)
);

CREATE TABLE kidbot.play_session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL,
  child_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','revoked')),
  credential_digest bytea NOT NULL UNIQUE CHECK (octet_length(credential_digest) = 32),
  account_epoch bigint NOT NULL CHECK (account_epoch >= 0),
  child_epoch bigint NOT NULL CHECK (child_epoch >= 0),
  core_consent_epoch bigint NOT NULL CHECK (core_consent_epoch >= 0),
  grant_epoch bigint NOT NULL CHECK (grant_epoch > 0),
  issued_at_ms bigint NOT NULL CHECK (issued_at_ms >= 0),
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms > issued_at_ms),
  UNIQUE (parent_id,child_id,grant_id,id),
  FOREIGN KEY (parent_id,child_id,grant_id) REFERENCES kidbot.device_grant(parent_id,child_id,id)
);
CREATE UNIQUE INDEX one_active_play_session_per_grant ON kidbot.play_session(grant_id) WHERE state='active';

CREATE FUNCTION kidbot.guard_device_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM kidbot.activation a WHERE a.id=NEW.activation_id
        AND a.state='consumed' AND a.parent_id=NEW.parent_id AND a.child_id=NEW.child_id
        AND a.device_id=NEW.device_id AND a.account_epoch=NEW.account_epoch
        AND a.child_epoch=NEW.child_epoch AND a.core_consent_epoch=NEW.core_consent_epoch
        AND a.approved_at_ms <= NEW.issued_at_ms AND NEW.issued_at_ms < a.expires_at_ms) THEN
      RAISE EXCEPTION 'consumed activation required' USING ERRCODE='23514';
    END IF;
  ELSIF
    ROW(NEW.id,NEW.activation_id,NEW.device_id,NEW.parent_id,NEW.child_id,NEW.issued_at_ms,NEW.expires_at_ms,
        NEW.account_epoch,NEW.child_epoch,NEW.core_consent_epoch)
      IS DISTINCT FROM
    ROW(OLD.id,OLD.activation_id,OLD.device_id,OLD.parent_id,OLD.child_id,OLD.issued_at_ms,OLD.expires_at_ms,
        OLD.account_epoch,OLD.child_epoch,OLD.core_consent_epoch)
    OR OLD.state='revoked' OR NEW.version <> OLD.version + 1
    OR NEW.last_foreground_at_ms < OLD.last_foreground_at_ms
    OR (NEW.inactivity_expires_at_ms > OLD.inactivity_expires_at_ms
        AND NEW.last_foreground_at_ms <= OLD.last_foreground_at_ms)
    OR (NEW.state='revoked' AND NEW.security_epoch <> OLD.security_epoch + 1)
    OR (NEW.state='active' AND NEW.security_epoch <> OLD.security_epoch) THEN
    RAISE EXCEPTION 'invalid device grant transition' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER validate_device_grant BEFORE INSERT OR UPDATE ON kidbot.device_grant
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_device_grant();

CREATE FUNCTION kidbot.guard_play_session() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM kidbot.device_grant g WHERE g.id=NEW.grant_id
        AND g.state='active' AND g.parent_id=NEW.parent_id AND g.child_id=NEW.child_id
        AND g.security_epoch=NEW.grant_epoch AND g.account_epoch=NEW.account_epoch
        AND g.child_epoch=NEW.child_epoch AND g.core_consent_epoch=NEW.core_consent_epoch
        AND NEW.issued_at_ms >= g.issued_at_ms AND NEW.expires_at_ms <= g.expires_at_ms
        AND NEW.expires_at_ms <= g.inactivity_expires_at_ms) THEN
      RAISE EXCEPTION 'active matching grant required' USING ERRCODE='23514';
    END IF;
  ELSIF OLD.state <> 'active' OR NEW.state <> 'revoked'
    OR (to_jsonb(NEW)-'state') IS DISTINCT FROM (to_jsonb(OLD)-'state') THEN
    RAISE EXCEPTION 'invalid play session transition' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER validate_play_session BEFORE INSERT OR UPDATE ON kidbot.play_session
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_play_session();

ALTER TABLE kidbot.device_grant ADD COLUMN credential_revision bigint NOT NULL DEFAULT 1 CHECK (credential_revision>0);
-- The envelope exists only during the delivery retry interval. A spent
-- credential fingerprint outlives it so a later reuse can revoke its family.
CREATE TABLE kidbot.device_delivery (
  kind text NOT NULL CHECK (kind IN ('activation','renewal')),
  spent_digest bytea NOT NULL CHECK (octet_length(spent_digest)=32),
  confirmation_digest bytea CHECK (octet_length(confirmation_digest)=32),
  request_key uuid NOT NULL,
  prior_version bigint NOT NULL CHECK (prior_version > 0),
  grant_id uuid NOT NULL REFERENCES kidbot.device_grant(id),
  session_id uuid NOT NULL REFERENCES kidbot.play_session(id),
  retry_until_ms bigint NOT NULL,
  forget_at_ms bigint NOT NULL CHECK (forget_at_ms >= retry_until_ms),
  envelope text CHECK (octet_length(envelope) BETWEEN 1 AND 8192),
  PRIMARY KEY (kind,spent_digest),
  CHECK ((kind='activation')=(confirmation_digest IS NOT NULL))
);
CREATE INDEX device_delivery_expiry ON kidbot.device_delivery(forget_at_ms);
CREATE INDEX device_envelope_expiry ON kidbot.device_delivery(retry_until_ms) WHERE envelope IS NOT NULL;

CREATE FUNCTION kidbot.purge_device_delivery(now_ms bigint) RETURNS void LANGUAGE sql AS $$
  UPDATE kidbot.device_delivery SET envelope=NULL WHERE envelope IS NOT NULL AND retry_until_ms <= now_ms;
  DELETE FROM kidbot.device_delivery WHERE forget_at_ms <= now_ms;
$$;
