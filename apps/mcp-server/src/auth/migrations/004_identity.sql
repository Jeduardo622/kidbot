-- Only opaque keyed lookup indexes and encrypted server-side contact/PKCE/delivery data.
ALTER TABLE kidbot.parent_account ADD COLUMN contact_index bytea CHECK (octet_length(contact_index)=32);
ALTER TABLE kidbot.parent_account ADD COLUMN auth_not_before_ms bigint NOT NULL DEFAULT 0 CHECK (auth_not_before_ms>=0);
CREATE INDEX parent_verified_contact ON kidbot.parent_account(contact_index) WHERE contact_index IS NOT NULL;
ALTER TABLE kidbot.parent_identity ADD UNIQUE(parent_id,issuer,subject);
ALTER TABLE kidbot.recovery_attempt ADD UNIQUE(parent_id,id);

CREATE TABLE kidbot.parent_login (
  browser_hash bytea PRIMARY KEY CHECK (octet_length(browser_hash)=32),
  state_hash bytea UNIQUE NOT NULL CHECK (octet_length(state_hash)=32),
  challenge_ciphertext text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('login','step_up')),
  shared_device boolean NOT NULL,
  parent_id uuid,
  parent_session_id uuid,
  action text,
  payload_digest bytea,
  intent_ciphertext text,
  session_handle_hash bytea CHECK (octet_length(session_handle_hash)=32),
  created_at_ms bigint NOT NULL,
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms>created_at_ms),
  FOREIGN KEY (parent_id,parent_session_id) REFERENCES kidbot.parent_session(parent_id,id) MATCH FULL,
  CHECK ((kind='login' AND parent_id IS NULL AND action IS NULL AND payload_digest IS NULL AND intent_ciphertext IS NULL AND session_handle_hash IS NULL)
      OR (kind='step_up' AND parent_id IS NOT NULL AND action IS NOT NULL AND payload_digest IS NOT NULL
          AND octet_length(payload_digest)=32 AND intent_ciphertext IS NOT NULL AND session_handle_hash IS NOT NULL))
);
-- Fresh interactive step-up rotates the secret while retaining the logical session ID on pending
-- device reviews. Revocation, ownership, initial authentication and absolute expiry remain immutable.
CREATE OR REPLACE FUNCTION kidbot.guard_parent_session() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW)-ARRAY['idle_expires_at_ms','revoked_at_ms','token_hash']) <>
     (to_jsonb(OLD)-ARRAY['idle_expires_at_ms','revoked_at_ms','token_hash'])
    OR (OLD.revoked_at_ms IS NOT NULL AND NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'invalid session change' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE INDEX parent_login_expiry ON kidbot.parent_login(expires_at_ms);
CREATE TABLE kidbot.parent_action_intent (
  proof_id uuid PRIMARY KEY REFERENCES kidbot.action_proof(id) ON DELETE CASCADE,
  ciphertext text NOT NULL
);
CREATE FUNCTION kidbot.discard_used_intent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM kidbot.parent_action_intent WHERE proof_id=NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER discard_used_intent AFTER UPDATE OF consumed_at_ms ON kidbot.action_proof
  FOR EACH ROW EXECUTE FUNCTION kidbot.discard_used_intent();

CREATE TABLE kidbot.parent_contact_change (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL UNIQUE REFERENCES kidbot.parent_account(id),
  session_id uuid NOT NULL,
  epoch bigint NOT NULL,
  new_index bytea NOT NULL CHECK (octet_length(new_index)=32),
  new_ciphertext bytea NOT NULL,
  challenge_hash bytea NOT NULL CHECK (octet_length(challenge_hash)=32),
  expires_at_ms bigint NOT NULL,
  failures smallint NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 5),
  FOREIGN KEY(parent_id,session_id) REFERENCES kidbot.parent_session(parent_id,id)
);

CREATE TABLE kidbot.parent_factor_operation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL REFERENCES kidbot.parent_account(id),
  issuer text NOT NULL,
  subject text NOT NULL,
  session_id uuid,
  recovery_id uuid,
  security_epoch bigint NOT NULL,
  operation text NOT NULL CHECK (operation IN ('add','remove','replace')),
  created_at_ms bigint NOT NULL,
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms>created_at_ms),
  FOREIGN KEY(parent_id,issuer,subject) REFERENCES kidbot.parent_identity(parent_id,issuer,subject),
  FOREIGN KEY(parent_id,recovery_id) REFERENCES kidbot.recovery_attempt(parent_id,id),
  FOREIGN KEY(parent_id,session_id) REFERENCES kidbot.parent_session(parent_id,id),
  CHECK ((operation='replace') = (recovery_id IS NOT NULL)),
  CHECK ((operation='replace') = (session_id IS NULL))
);
CREATE UNIQUE INDEX one_parent_factor_operation ON kidbot.parent_factor_operation(parent_id);
CREATE TABLE kidbot.parent_mail (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL REFERENCES kidbot.parent_account(id),
  sealed_message text NOT NULL,
  expires_at_ms bigint NOT NULL,
  lease uuid,
  lease_until_ms bigint,
  CHECK ((lease IS NULL)=(lease_until_ms IS NULL))
);
CREATE TABLE kidbot.parent_auth_budget (
  bucket bytea PRIMARY KEY CHECK (octet_length(bucket)=32),
  window_start_ms bigint NOT NULL,
  count integer NOT NULL CHECK (count>0)
);
CREATE INDEX parent_auth_budget_expiry ON kidbot.parent_auth_budget(window_start_ms);

-- A callback from before identity deletion must never silently create a replacement account.
CREATE TABLE kidbot.closed_identity (
  binding_hash bytea PRIMARY KEY CHECK (octet_length(binding_hash)=32),
  parent_id uuid NOT NULL
);
CREATE FUNCTION kidbot.close_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO kidbot.closed_identity(binding_hash,parent_id) VALUES
    (sha256(convert_to(jsonb_build_array(OLD.issuer,OLD.subject)::text,'UTF8')),OLD.parent_id) ON CONFLICT DO NOTHING;
  RETURN OLD;
END $$;
CREATE TRIGGER close_identity BEFORE DELETE ON kidbot.parent_identity
  FOR EACH ROW EXECUTE FUNCTION kidbot.close_identity();
CREATE TRIGGER immutable_closed_identity BEFORE UPDATE ON kidbot.closed_identity
  FOR EACH ROW EXECUTE FUNCTION kidbot.immutable_row();
CREATE TRIGGER immutable_login BEFORE UPDATE ON kidbot.parent_login
  FOR EACH ROW EXECUTE FUNCTION kidbot.immutable_row();
CREATE TRIGGER immutable_factor_operation BEFORE UPDATE ON kidbot.parent_factor_operation
  FOR EACH ROW EXECUTE FUNCTION kidbot.immutable_row();
CREATE TRIGGER immutable_intent BEFORE UPDATE ON kidbot.parent_action_intent
  FOR EACH ROW EXECUTE FUNCTION kidbot.immutable_row();
