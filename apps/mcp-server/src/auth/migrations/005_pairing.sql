-- All identifiers in these short-lived records are service-generated or keyed
-- digests. Start and lookup limits are shared by every BFF instance.
CREATE TABLE kidbot.pairing_budget (
  bucket bytea PRIMARY KEY CHECK (octet_length(bucket)=32),
  accepted_ms bigint[] NOT NULL DEFAULT '{}',
  expires_at_ms bigint NOT NULL
);
CREATE INDEX pairing_budget_expiry ON kidbot.pairing_budget(expires_at_ms);

CREATE FUNCTION kidbot.charge_pairing_budget(bucket_id bytea, now_ms bigint, window_ms bigint, max_count integer)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  recent bigint[];
BEGIN
  IF now_ms < 0 OR window_ms <= 0 OR max_count NOT BETWEEN 1 AND 10000 THEN
    RAISE EXCEPTION 'invalid pairing budget';
  END IF;
  INSERT INTO kidbot.pairing_budget(bucket,expires_at_ms) VALUES(bucket_id,now_ms+window_ms)
    ON CONFLICT DO NOTHING;
  SELECT accepted_ms INTO recent FROM kidbot.pairing_budget WHERE bucket=bucket_id FOR UPDATE;
  SELECT ARRAY(SELECT t FROM unnest(recent) t WHERE t > now_ms-window_ms) INTO recent;
  IF cardinality(recent) >= max_count THEN RETURN false; END IF;
  UPDATE kidbot.pairing_budget SET accepted_ms=array_append(recent,now_ms),expires_at_ms=now_ms+window_ms
    WHERE bucket=bucket_id;
  RETURN true;
END $$;

CREATE TABLE kidbot.pairing_start (
  bootstrap_digest bytea PRIMARY KEY CHECK (octet_length(bootstrap_digest)=32),
  challenge_digest bytea NOT NULL UNIQUE CHECK (octet_length(challenge_digest)=32),
  created_at_ms bigint NOT NULL,
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms > created_at_ms)
);
CREATE INDEX pairing_start_expiry ON kidbot.pairing_start(expires_at_ms);
CREATE INDEX activation_live ON kidbot.activation(expires_at_ms) WHERE state IN ('pending','awaiting_confirmation');
CREATE INDEX activation_review_parent ON kidbot.activation_review(parent_id,expires_at_ms);
CREATE INDEX activation_review_lookup ON kidbot.activation_review(activation_id,parent_session_id,activation_version);
ALTER TABLE kidbot.activation_review DROP CONSTRAINT activation_review_activation_id_fkey;
ALTER TABLE kidbot.activation_review ADD FOREIGN KEY(activation_id) REFERENCES kidbot.activation(id) ON DELETE CASCADE;

CREATE TABLE kidbot.pairing_poll (
  activation_id uuid PRIMARY KEY REFERENCES kidbot.activation(id) ON DELETE CASCADE,
  next_at_ms bigint NOT NULL,
  interval_ms integer NOT NULL DEFAULT 5000 CHECK (interval_ms BETWEEN 5000 AND 30000)
);

CREATE TABLE kidbot.pairing_approval_result (
  review_id uuid PRIMARY KEY REFERENCES kidbot.activation_review(id) ON DELETE CASCADE,
  request_key uuid NOT NULL,
  parent_id uuid NOT NULL,
  child_id uuid NOT NULL,
  FOREIGN KEY(parent_id,child_id) REFERENCES kidbot.child_profile(parent_id,id),
  UNIQUE (parent_id,request_key)
);
CREATE TRIGGER immutable_pairing_approval BEFORE UPDATE ON kidbot.pairing_approval_result
  FOR EACH ROW EXECUTE FUNCTION kidbot.immutable_row();

CREATE INDEX device_scope ON kidbot.device_grant(parent_id,child_id) WHERE state='active';
-- Caps and the parent device list must agree about invalidated grant families.
-- Keep the stored rows for revocation, cleanup and audit evidence.
CREATE FUNCTION kidbot.device_states(p_parent uuid,p_now bigint)
RETURNS TABLE(id uuid,child_id uuid,effective_state text) LANGUAGE sql STABLE AS $$
  SELECT g.id,g.child_id,
    CASE WHEN g.state <> 'active' THEN g.state
         WHEN g.expires_at_ms <= p_now OR g.inactivity_expires_at_ms <= p_now THEN 'expired'
         WHEN p.state <> 'active' OR c.state <> 'active' OR p.security_epoch <> g.account_epoch
           OR c.security_epoch <> g.child_epoch OR g.issued_at_ms > p_now
           OR e.security_epoch IS DISTINCT FROM g.core_consent_epoch
           OR e.receipt_id IS DISTINCT FROM a.receipt_id THEN 'revoked'
         ELSE 'active' END
  FROM kidbot.device_grant g JOIN kidbot.child_profile c ON c.id=g.child_id AND c.parent_id=g.parent_id
    JOIN kidbot.parent_account p ON p.id=c.parent_id
    JOIN kidbot.activation a ON a.id=g.activation_id
    LEFT JOIN LATERAL kidbot.effective_child_consent(g.parent_id,g.child_id,'core_play',p_now) e ON true
  WHERE g.parent_id=p_parent
$$;
ALTER TABLE kidbot.outbox_event ADD COLUMN grant_id uuid;
ALTER TABLE kidbot.outbox_event ADD FOREIGN KEY(parent_id,child_id,grant_id)
  REFERENCES kidbot.device_grant(parent_id,child_id,id);

CREATE FUNCTION kidbot.guard_credential_rotation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.credential_revision <> OLD.credential_revision +
    (CASE WHEN NEW.credential_digest IS DISTINCT FROM OLD.credential_digest THEN 1 ELSE 0 END) THEN
    RAISE EXCEPTION 'invalid credential rotation' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER validate_credential_rotation BEFORE UPDATE ON kidbot.device_grant
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_credential_rotation();

CREATE FUNCTION kidbot.purge_pairing_transients(now_ms bigint) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM kidbot.purge_device_delivery(now_ms);
  DELETE FROM kidbot.pairing_start WHERE expires_at_ms <= now_ms;
  DELETE FROM kidbot.pairing_budget WHERE expires_at_ms <= now_ms;
  UPDATE kidbot.activation SET state='expired',version=version+1,
    bootstrap_digest=NULL,code_digest=NULL,confirmation_digest=NULL
    WHERE state IN ('pending','awaiting_confirmation') AND expires_at_ms <= now_ms;
  DELETE FROM kidbot.activation_handoff h USING kidbot.activation a
    WHERE h.activation_id=a.id AND a.state IN ('expired','cancelled') AND a.expires_at_ms<=now_ms-86400000;
  DELETE FROM kidbot.activation WHERE state IN ('expired','cancelled') AND expires_at_ms<=now_ms-86400000;
END $$;
