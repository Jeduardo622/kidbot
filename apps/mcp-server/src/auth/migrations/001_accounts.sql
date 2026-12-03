-- Additive control-plane schema. Times are trusted server-supplied Unix milliseconds.
-- Runtime principals must never have DDL, policy-publication or verifier ingestion privileges.
CREATE SCHEMA IF NOT EXISTS kidbot;

CREATE FUNCTION kidbot.immutable_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'immutable evidence' USING ERRCODE = '23514';
END $$;

CREATE FUNCTION kidbot.valid_purposes(choices text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT coalesce(cardinality(choices) BETWEEN 1 AND 4 AND array_ndims(choices) = 1
    AND choices @> ARRAY['core_play'] AND choices <@
      ARRAY['core_play','metadata_history','microphone_input','speech_playback']
    AND cardinality(choices) = (SELECT count(DISTINCT choice) FROM unnest(choices) choice), false)
$$;

CREATE TABLE kidbot.parent_account (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  state text NOT NULL DEFAULT 'onboarding'
    CHECK (state IN ('onboarding','active','recovery_restricted','locked','deleting','deleted')),
  security_epoch bigint NOT NULL DEFAULT 1 CHECK (security_epoch > 0),
  consent_generation bigint NOT NULL DEFAULT 1 CHECK (consent_generation > 0),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  jurisdiction text NOT NULL CHECK (length(jurisdiction) BETWEEN 1 AND 80),
  notice_contact_ciphertext bytea,
  contact_verified_at_ms bigint,
  created_at_ms bigint NOT NULL CHECK (created_at_ms >= 0),
  CHECK (state <> 'active' OR
    (octet_length(notice_contact_ciphertext) > 0 AND notice_contact_ciphertext IS NOT NULL
      AND contact_verified_at_ms IS NOT NULL AND contact_verified_at_ms >= created_at_ms))
);

CREATE FUNCTION kidbot.guard_account_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.created_at_ms <> OLD.created_at_ms OR NEW.jurisdiction <> OLD.jurisdiction
    OR NEW.consent_generation < OLD.consent_generation OR NEW.security_epoch < OLD.security_epoch
    OR (OLD.state = 'deleted' AND NEW.state <> 'deleted')
    OR (OLD.state = 'deleting' AND NEW.state NOT IN ('deleting','deleted')) THEN
    RAISE EXCEPTION 'invalid account change' USING ERRCODE = '23514';
  END IF;
  NEW.version := OLD.version+1;
  IF OLD.state IS DISTINCT FROM NEW.state THEN NEW.security_epoch := OLD.security_epoch+1; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_account BEFORE UPDATE ON kidbot.parent_account
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_account_update();

CREATE TABLE kidbot.parent_identity (
  issuer text NOT NULL CHECK (length(issuer) BETWEEN 1 AND 2048),
  subject text NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  parent_id uuid NOT NULL REFERENCES kidbot.parent_account(id),
  linked_at_ms bigint NOT NULL CHECK (linked_at_ms >= 0),
  PRIMARY KEY (issuer,subject)
);
CREATE INDEX parent_identity_owner ON kidbot.parent_identity(parent_id);
CREATE TRIGGER immutable_identity BEFORE UPDATE ON kidbot.parent_identity
  FOR EACH ROW EXECUTE FUNCTION kidbot.immutable_row();

CREATE TABLE kidbot.parent_session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL REFERENCES kidbot.parent_account(id),
  token_hash bytea UNIQUE NOT NULL CHECK (octet_length(token_hash)=32),
  security_epoch bigint NOT NULL CHECK (security_epoch > 0),
  authenticated_at_ms bigint NOT NULL CHECK (authenticated_at_ms >= 0),
  idle_expires_at_ms bigint NOT NULL,
  expires_at_ms bigint NOT NULL,
  shared_device boolean NOT NULL DEFAULT false,
  revoked_at_ms bigint CHECK (revoked_at_ms >= authenticated_at_ms),
  UNIQUE(parent_id,id),
  CHECK (authenticated_at_ms < idle_expires_at_ms AND idle_expires_at_ms <= expires_at_ms)
);

CREATE FUNCTION kidbot.guard_parent_session() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - ARRAY['idle_expires_at_ms','revoked_at_ms']) <>
     (to_jsonb(OLD) - ARRAY['idle_expires_at_ms','revoked_at_ms'])
    OR (OLD.revoked_at_ms IS NOT NULL AND OLD.revoked_at_ms IS DISTINCT FROM NEW.revoked_at_ms) THEN
    RAISE EXCEPTION 'invalid session change' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_parent_session BEFORE UPDATE ON kidbot.parent_session
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_parent_session();

CREATE TABLE kidbot.action_proof (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL,
  parent_session_id uuid NOT NULL,
  action text NOT NULL CHECK (length(action) BETWEEN 1 AND 100),
  payload_digest bytea NOT NULL CHECK (octet_length(payload_digest)=32),
  verified_at_ms bigint NOT NULL CHECK (verified_at_ms >= 0),
  expires_at_ms bigint NOT NULL,
  consumed_at_ms bigint,
  FOREIGN KEY(parent_id,parent_session_id) REFERENCES kidbot.parent_session(parent_id,id),
  CHECK (expires_at_ms > verified_at_ms AND expires_at_ms <= verified_at_ms+120000),
  CHECK (consumed_at_ms >= verified_at_ms AND consumed_at_ms < expires_at_ms)
);

CREATE FUNCTION kidbot.consume_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.consumed_at_ms IS NOT NULL OR NEW.consumed_at_ms IS NULL OR
     (to_jsonb(NEW)-'consumed_at_ms') <> (to_jsonb(OLD)-'consumed_at_ms') THEN
    RAISE EXCEPTION 'spent or reassigned proof' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER single_use_action BEFORE UPDATE ON kidbot.action_proof
  FOR EACH ROW EXECUTE FUNCTION kidbot.consume_once();

CREATE FUNCTION kidbot.consume_action_proof(p_parent uuid,p_session uuid,p_proof uuid,
  p_action text,p_digest bytea,p_now bigint) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM kidbot.parent_account WHERE id=p_parent AND state='active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'authorization unavailable'; END IF;
  UPDATE kidbot.action_proof a SET consumed_at_ms=p_now
  FROM kidbot.parent_account p JOIN kidbot.parent_session s ON s.parent_id=p.id
  WHERE p.id=p_parent AND s.id=p_session AND s.revoked_at_ms IS NULL AND s.security_epoch=p.security_epoch
    AND s.authenticated_at_ms <= p_now AND p_now < least(s.idle_expires_at_ms,s.expires_at_ms)
    AND a.parent_id=p_parent AND a.parent_session_id=p_session AND a.id=p_proof AND a.action=p_action
    AND a.payload_digest=p_digest AND a.verified_at_ms <= p_now AND p_now < a.expires_at_ms
    AND a.consumed_at_ms IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'authorization unavailable'; END IF;
END $$;

CREATE TABLE kidbot.recovery_code (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL REFERENCES kidbot.parent_account(id),
  code_hash bytea NOT NULL UNIQUE CHECK (octet_length(code_hash)=32),
  issued_at_ms bigint NOT NULL CHECK (issued_at_ms >= 0),
  consumed_at_ms bigint CHECK (consumed_at_ms >= issued_at_ms)
);
CREATE TRIGGER single_use_recovery_code BEFORE UPDATE ON kidbot.recovery_code
  FOR EACH ROW EXECUTE FUNCTION kidbot.consume_once();
CREATE TABLE kidbot.recovery_attempt (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL REFERENCES kidbot.parent_account(id),
  principal_hash bytea UNIQUE NOT NULL CHECK (octet_length(principal_hash)=32),
  contact_challenge_hash bytea NOT NULL CHECK (octet_length(contact_challenge_hash)=32),
  security_epoch bigint NOT NULL CHECK (security_epoch > 0),
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','restricted','cooling','completed','rejected','expired')),
  failures smallint NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 5),
  created_at_ms bigint NOT NULL CHECK (created_at_ms >= 0),
  contact_expires_at_ms bigint NOT NULL,
  expires_at_ms bigint NOT NULL,
  cooling_until_ms bigint,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK (created_at_ms < contact_expires_at_ms AND contact_expires_at_ms <= expires_at_ms),
  CHECK (state <> 'cooling' OR cooling_until_ms IS NOT NULL)
);
CREATE UNIQUE INDEX one_open_recovery ON kidbot.recovery_attempt(parent_id)
  WHERE state IN ('pending','restricted','cooling');
CREATE FUNCTION kidbot.guard_recovery_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW)-ARRAY['state','version','failures','cooling_until_ms']) <>
     (to_jsonb(OLD)-ARRAY['state','version','failures','cooling_until_ms'])
    OR NEW.failures < OLD.failures OR (NEW.failures=5 AND NEW.state <> 'rejected')
    OR NOT ((OLD.state='pending' AND NEW.state IN ('pending','restricted','expired','rejected'))
      OR (OLD.state='restricted' AND NEW.state IN ('cooling','expired','rejected'))
      OR (OLD.state='cooling' AND NEW.state IN ('completed','rejected')))
    OR (OLD.cooling_until_ms IS NOT NULL AND NEW.cooling_until_ms IS DISTINCT FROM OLD.cooling_until_ms)
    OR (OLD.cooling_until_ms IS NULL AND NEW.cooling_until_ms IS NOT NULL AND NEW.state <> 'cooling') THEN
    RAISE EXCEPTION 'invalid recovery transition' USING ERRCODE = '23514';
  END IF;
  NEW.version := OLD.version+1;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_recovery BEFORE UPDATE ON kidbot.recovery_attempt
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_recovery_attempt();

CREATE TABLE kidbot.notice_version (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  content_digest bytea NOT NULL CHECK (octet_length(content_digest)=32),
  policy_version text NOT NULL CHECK (length(policy_version) BETWEEN 1 AND 128),
  recipient_version text NOT NULL CHECK (length(recipient_version) BETWEEN 1 AND 128),
  jurisdiction text NOT NULL,
  method_version text NOT NULL CHECK (length(method_version) BETWEEN 1 AND 128),
  published_at_ms bigint NOT NULL CHECK (published_at_ms >= 0),
  UNIQUE (jurisdiction,id),
  UNIQUE (jurisdiction,policy_version,recipient_version,method_version)
);
CREATE TRIGGER immutable_notice BEFORE UPDATE ON kidbot.notice_version
  FOR EACH ROW EXECUTE FUNCTION kidbot.immutable_row();
CREATE TABLE kidbot.current_notice (
  jurisdiction text PRIMARY KEY,
  notice_id uuid NOT NULL,
  FOREIGN KEY (jurisdiction,notice_id) REFERENCES kidbot.notice_version(jurisdiction,id)
);
CREATE FUNCTION kidbot.guard_notice_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.jurisdiction <> OLD.jurisdiction OR NOT EXISTS (
    SELECT 1 FROM kidbot.notice_version n JOIN kidbot.notice_version o ON o.id=OLD.notice_id
    WHERE n.id=NEW.notice_id AND n.published_at_ms > o.published_at_ms
  ) THEN RAISE EXCEPTION 'notice publication must advance' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_notice BEFORE UPDATE ON kidbot.current_notice
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_notice_change();

CREATE TABLE kidbot.consent_attempt (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL,
  parent_session_id uuid NOT NULL,
  notice_id uuid NOT NULL REFERENCES kidbot.notice_version(id),
  purposes text[] NOT NULL CHECK (kidbot.valid_purposes(purposes)),
  verifier_issuer text NOT NULL CHECK (length(verifier_issuer) BETWEEN 1 AND 2048),
  correlation text NOT NULL CHECK (length(correlation) BETWEEN 1 AND 255),
  method_version text NOT NULL,
  account_epoch bigint NOT NULL CHECK (account_epoch > 0),
  consent_generation bigint NOT NULL CHECK (consent_generation > 0),
  notice_delivered_at_ms bigint NOT NULL CHECK (notice_delivered_at_ms >= 0),
  accepted_at_ms bigint NOT NULL CHECK (accepted_at_ms >= notice_delivered_at_ms),
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms > accepted_at_ms),
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','verified','rejected','expired','revoked','renewal_required')),
  UNIQUE (verifier_issuer,correlation),
  UNIQUE (parent_id,id,notice_id),
  FOREIGN KEY (parent_id,parent_session_id) REFERENCES kidbot.parent_session(parent_id,id)
);
CREATE UNIQUE INDEX one_pending_notice_attempt ON kidbot.consent_attempt(parent_id,notice_id)
  WHERE state='pending';

CREATE FUNCTION kidbot.guard_consent_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (to_jsonb(NEW)-'state') <> (to_jsonb(OLD)-'state') OR
      (OLD.state <> 'pending' AND NOT (OLD.state='verified' AND NEW.state IN ('revoked','renewal_required'))) THEN
      RAISE EXCEPTION 'closed consent attempt' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  PERFORM 1 FROM kidbot.parent_account p
    JOIN kidbot.parent_session s ON s.parent_id=p.id
    JOIN kidbot.current_notice c ON c.jurisdiction=p.jurisdiction
    JOIN kidbot.notice_version n ON n.id=c.notice_id
    WHERE p.id=NEW.parent_id AND p.state='active' AND p.security_epoch=NEW.account_epoch
      AND p.consent_generation=NEW.consent_generation AND s.security_epoch=p.security_epoch
      AND s.id=NEW.parent_session_id AND s.revoked_at_ms IS NULL
      AND s.authenticated_at_ms <= NEW.accepted_at_ms AND NEW.accepted_at_ms < least(s.expires_at_ms,s.idle_expires_at_ms)
      AND n.id=NEW.notice_id AND n.method_version=NEW.method_version AND n.published_at_ms <= NEW.notice_delivered_at_ms
    FOR UPDATE OF p;
  IF NOT FOUND OR NEW.state <> 'pending' THEN RAISE EXCEPTION 'consent attempt unavailable'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_attempt BEFORE INSERT OR UPDATE ON kidbot.consent_attempt
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_consent_attempt();

CREATE TABLE kidbot.verification_receipt (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL,
  attempt_id uuid NOT NULL UNIQUE,
  notice_id uuid NOT NULL,
  issuer text NOT NULL,
  verifier_event_id text NOT NULL CHECK (length(verifier_event_id) BETWEEN 1 AND 255),
  result text NOT NULL CHECK (result IN ('verified','rejected')),
  signing_key_id text NOT NULL CHECK (length(signing_key_id) BETWEEN 1 AND 255),
  evidence_digest bytea NOT NULL CHECK (octet_length(evidence_digest)=32),
  issued_at_ms bigint NOT NULL CHECK (issued_at_ms >= 0),
  accepted_at_ms bigint NOT NULL CHECK (accepted_at_ms >= 0),
  valid_until_ms bigint CHECK (valid_until_ms > issued_at_ms),
  UNIQUE(issuer,verifier_event_id),
  UNIQUE(parent_id,id),
  FOREIGN KEY(parent_id,attempt_id,notice_id) REFERENCES kidbot.consent_attempt(parent_id,id,notice_id)
);
CREATE TRIGGER immutable_receipt BEFORE UPDATE ON kidbot.verification_receipt
  FOR EACH ROW EXECUTE FUNCTION kidbot.immutable_row();

-- Called after the trusted verifier adapter has authenticated and validated the signed claims.
-- The adapter supplies server-derived correlation, notice, purpose/method binding and evidence digest.
CREATE FUNCTION kidbot.settle_consent(p_attempt uuid,p_parent uuid,p_notice uuid,p_issuer text,
  p_correlation text,p_event text,p_result text,p_key text,p_digest bytea,
  p_issued bigint,p_valid_until bigint,p_now bigint) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  account kidbot.parent_account%ROWTYPE;
  attempt kidbot.consent_attempt%ROWTYPE;
  prior kidbot.verification_receipt%ROWTYPE;
  receipt_id uuid;
BEGIN
  SELECT * INTO STRICT account FROM kidbot.parent_account WHERE id=p_parent FOR UPDATE;
  SELECT * INTO attempt FROM kidbot.consent_attempt WHERE id=p_attempt AND parent_id=p_parent
    AND notice_id=p_notice AND verifier_issuer=p_issuer AND correlation=p_correlation FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'consent attempt unavailable'; END IF;
  SELECT * INTO prior FROM kidbot.verification_receipt WHERE issuer=p_issuer AND verifier_event_id=p_event;
  IF FOUND THEN
    IF (prior.attempt_id,prior.result,prior.signing_key_id,prior.evidence_digest,prior.issued_at_ms,prior.valid_until_ms)
      IS DISTINCT FROM (p_attempt,p_result,p_key,p_digest,p_issued,p_valid_until) THEN
      RAISE EXCEPTION 'conflicting consent evidence';
    END IF;
    RETURN prior.id; -- Acknowledgement only. Never reopen or create a binding on replay.
  END IF;
  PERFORM 1 FROM kidbot.current_notice WHERE jurisdiction=account.jurisdiction AND notice_id=p_notice FOR SHARE;
  IF NOT FOUND OR account.state <> 'active' OR account.security_epoch <> attempt.account_epoch
    OR account.consent_generation <> attempt.consent_generation OR attempt.state <> 'pending'
    OR p_now IS NULL OR p_issued IS NULL OR p_now < attempt.accepted_at_ms OR p_now >= attempt.expires_at_ms
    OR p_issued < attempt.accepted_at_ms OR p_issued >= attempt.expires_at_ms
    OR p_issued < p_now-300000 OR p_issued > p_now+300000 OR p_valid_until <= p_now THEN
    RAISE EXCEPTION 'consent attempt unavailable';
  END IF;
  INSERT INTO kidbot.verification_receipt(parent_id,attempt_id,notice_id,issuer,verifier_event_id,
    result,signing_key_id,evidence_digest,issued_at_ms,accepted_at_ms,valid_until_ms)
    VALUES(p_parent,p_attempt,p_notice,p_issuer,p_event,p_result,p_key,p_digest,p_issued,p_now,p_valid_until)
    RETURNING id INTO receipt_id;
  UPDATE kidbot.consent_attempt SET state=p_result WHERE id=p_attempt;
  RETURN receipt_id;
EXCEPTION WHEN no_data_found THEN RAISE EXCEPTION 'consent attempt unavailable';
END $$;

CREATE TABLE kidbot.child_profile (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL REFERENCES kidbot.parent_account(id),
  age_band text NOT NULL CHECK (age_band IN ('4-6','7-9','10-12')),
  preset text NOT NULL CHECK (preset IN ('blue_fox','green_turtle','gold_owl')),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','suspended','deleting','deleted')),
  security_epoch bigint NOT NULL DEFAULT 1 CHECK (security_epoch > 0),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at_ms bigint NOT NULL CHECK (created_at_ms >= 0),
  core_binding_id uuid NOT NULL,
  core_purpose text GENERATED ALWAYS AS ('core_play'::text) STORED,
  UNIQUE(parent_id,id)
);

CREATE FUNCTION kidbot.guard_child_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.parent_id <> OLD.parent_id OR NEW.created_at_ms <> OLD.created_at_ms
    OR NEW.security_epoch < OLD.security_epoch OR (OLD.state='deleted' AND NEW.state <> 'deleted')
    OR (OLD.state='deleting' AND NEW.state NOT IN ('deleting','deleted')) THEN
    RAISE EXCEPTION 'invalid profile change' USING ERRCODE = '23514';
  END IF;
  NEW.version := OLD.version+1;
  IF (NEW.state,NEW.age_band,NEW.core_binding_id) IS DISTINCT FROM
     (OLD.state,OLD.age_band,OLD.core_binding_id) THEN NEW.security_epoch := OLD.security_epoch+1; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_child BEFORE UPDATE ON kidbot.child_profile
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_child_update();

CREATE TABLE kidbot.consent_binding (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL,
  child_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('core_play','metadata_history','microphone_input','speech_playback')),
  security_epoch bigint NOT NULL CHECK (security_epoch > 0),
  effective_at_ms bigint NOT NULL CHECK (effective_at_ms >= 0),
  ended_at_ms bigint CHECK (ended_at_ms >= effective_at_ms),
  UNIQUE (parent_id,child_id,purpose,id),
  UNIQUE (child_id,purpose,security_epoch),
  UNIQUE (child_id,purpose,receipt_id),
  FOREIGN KEY (parent_id,child_id) REFERENCES kidbot.child_profile(parent_id,id),
  FOREIGN KEY (parent_id,receipt_id) REFERENCES kidbot.verification_receipt(parent_id,id)
);
CREATE UNIQUE INDEX one_current_purpose ON kidbot.consent_binding(child_id,purpose) WHERE ended_at_ms IS NULL;
ALTER TABLE kidbot.child_profile ADD CONSTRAINT core_binding_for_child
  FOREIGN KEY (parent_id,id,core_purpose,core_binding_id)
  REFERENCES kidbot.consent_binding(parent_id,child_id,purpose,id) DEFERRABLE INITIALLY DEFERRED;

-- The notice ID binds the immutable policy, delivery digest, recipients and method version.
CREATE FUNCTION kidbot.current_account_receipts(p_parent uuid,p_now bigint)
RETURNS TABLE(receipt_id uuid,notice_id uuid,purposes text[],issued_at_ms bigint,valid_until_ms bigint)
LANGUAGE sql STABLE AS $$
  SELECT r.id,r.notice_id,a.purposes,r.issued_at_ms,r.valid_until_ms
  FROM kidbot.parent_account p
  JOIN kidbot.current_notice n ON n.jurisdiction=p.jurisdiction
  JOIN kidbot.consent_attempt a ON a.parent_id=p.id AND a.notice_id=n.notice_id
  JOIN kidbot.verification_receipt r ON r.attempt_id=a.id AND r.parent_id=p.id
  WHERE p.id=p_parent AND p.state='active' AND a.state='verified' AND r.result='verified'
    AND a.consent_generation=p.consent_generation AND r.accepted_at_ms <= p_now
    AND r.issued_at_ms <= p_now AND (r.valid_until_ms IS NULL OR p_now < r.valid_until_ms)
$$;

CREATE FUNCTION kidbot.guard_binding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  generation bigint;
  previous_end bigint;
  issuance bigint;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (to_jsonb(NEW)-'ended_at_ms') <> (to_jsonb(OLD)-'ended_at_ms')
      OR OLD.ended_at_ms IS NOT NULL OR NEW.ended_at_ms IS NULL THEN
      RAISE EXCEPTION 'closed consent binding' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  PERFORM 1 FROM kidbot.parent_account WHERE id=NEW.parent_id AND state='active' FOR UPDATE;
  PERFORM 1 FROM kidbot.child_profile WHERE id=NEW.child_id AND parent_id=NEW.parent_id
    AND state IN ('active','suspended') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'profile unavailable'; END IF;
  SELECT r.issued_at_ms INTO issuance FROM kidbot.current_account_receipts(NEW.parent_id,NEW.effective_at_ms) r
    WHERE r.receipt_id=NEW.receipt_id AND NEW.purpose=ANY(r.purposes);
  IF NOT FOUND OR NEW.ended_at_ms IS NOT NULL THEN RAISE EXCEPTION 'consent required'; END IF;
  SELECT coalesce(max(b.security_epoch),0)+1,max(b.ended_at_ms) INTO generation,previous_end
    FROM kidbot.consent_binding b WHERE b.child_id=NEW.child_id AND b.purpose=NEW.purpose;
  IF NEW.security_epoch <> generation OR issuance <= previous_end THEN
    RAISE EXCEPTION 'stale consent evidence';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_binding BEFORE INSERT OR UPDATE ON kidbot.consent_binding
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_binding();

CREATE FUNCTION kidbot.effective_child_consent(p_parent uuid,p_child uuid,p_purpose text,p_now bigint)
RETURNS TABLE(receipt_id uuid,notice_id uuid,policy_version text,security_epoch bigint,effective_at_ms bigint,valid_until_ms bigint)
LANGUAGE sql STABLE AS $$
  SELECT r.receipt_id,r.notice_id,n.policy_version,b.security_epoch,b.effective_at_ms,r.valid_until_ms
  FROM kidbot.child_profile c
  JOIN kidbot.consent_binding b ON b.parent_id=c.parent_id AND b.child_id=c.id
  JOIN kidbot.current_account_receipts(p_parent,p_now) r ON r.receipt_id=b.receipt_id
  JOIN kidbot.notice_version n ON n.id=r.notice_id
  WHERE c.parent_id=p_parent AND c.id=p_child AND c.state='active' AND b.purpose=p_purpose
    AND b.ended_at_ms IS NULL AND b.effective_at_ms <= p_now
    AND EXISTS (
      SELECT 1 FROM kidbot.consent_binding core
      JOIN kidbot.current_account_receipts(p_parent,p_now) cr ON cr.receipt_id=core.receipt_id
      WHERE core.id=c.core_binding_id AND core.ended_at_ms IS NULL AND core.effective_at_ms <= p_now
    )
$$;

CREATE FUNCTION kidbot.create_child(p_parent uuid,p_receipt uuid,p_age text,p_preset text,
  p_purposes text[],p_now bigint) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  child_id uuid := gen_random_uuid();
  core_id uuid := gen_random_uuid();
BEGIN
  PERFORM 1 FROM kidbot.parent_account WHERE id=p_parent AND state='active' FOR UPDATE;
  IF NOT FOUND OR kidbot.valid_purposes(p_purposes) IS NOT TRUE THEN RAISE EXCEPTION 'consent required'; END IF;
  -- This statement must observe and lock current publication before writing any child data.
  PERFORM 1 FROM kidbot.current_notice n JOIN kidbot.parent_account p ON p.jurisdiction=n.jurisdiction
    WHERE p.id=p_parent FOR SHARE OF n;
  IF NOT EXISTS (SELECT 1 FROM kidbot.current_account_receipts(p_parent,p_now) r
                 WHERE r.receipt_id=p_receipt AND p_purposes <@ r.purposes) THEN
    RAISE EXCEPTION 'consent required';
  END IF;
  INSERT INTO kidbot.child_profile(id,parent_id,age_band,preset,created_at_ms,core_binding_id)
    VALUES(child_id,p_parent,p_age,p_preset,p_now,core_id);
  INSERT INTO kidbot.consent_binding(id,parent_id,child_id,receipt_id,purpose,security_epoch,effective_at_ms)
    SELECT CASE WHEN purpose='core_play' THEN core_id ELSE gen_random_uuid() END,
      p_parent,child_id,p_receipt,purpose,1,p_now FROM unnest(p_purposes) purpose;
  RETURN child_id;
END $$;

CREATE FUNCTION kidbot.withdraw_child_purpose(p_parent uuid,p_child uuid,p_purpose text,
  p_expected_epoch bigint,p_now bigint) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM kidbot.parent_account WHERE id=p_parent AND state IN ('active','recovery_restricted','locked') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'scope unavailable'; END IF;
  PERFORM 1 FROM kidbot.child_profile WHERE id=p_child AND parent_id=p_parent AND state IN ('active','suspended') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'scope unavailable'; END IF;
  UPDATE kidbot.consent_binding SET ended_at_ms=p_now
    WHERE parent_id=p_parent AND child_id=p_child AND purpose=p_purpose AND ended_at_ms IS NULL AND security_epoch=p_expected_epoch;
  IF NOT FOUND OR p_now IS NULL THEN RAISE EXCEPTION 'consent version conflict'; END IF;
  IF p_purpose='core_play' THEN
    UPDATE kidbot.consent_binding SET ended_at_ms=p_now WHERE parent_id=p_parent AND child_id=p_child AND ended_at_ms IS NULL;
    UPDATE kidbot.child_profile SET state='suspended' WHERE id=p_child;
  END IF;
END $$;

CREATE FUNCTION kidbot.bind_child_purpose(p_parent uuid,p_child uuid,p_purpose text,p_receipt uuid,
  p_profile_version bigint,p_now bigint) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE
  new_id uuid := gen_random_uuid();
  generation bigint;
BEGIN
  PERFORM 1 FROM kidbot.parent_account WHERE id=p_parent AND state='active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'scope unavailable'; END IF;
  PERFORM 1 FROM kidbot.current_notice n JOIN kidbot.parent_account p ON p.jurisdiction=n.jurisdiction
    WHERE p.id=p_parent FOR SHARE OF n;
  PERFORM 1 FROM kidbot.child_profile WHERE id=p_child AND parent_id=p_parent AND version=p_profile_version
    AND (state='active' OR (state='suspended' AND p_purpose='core_play')) FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'scope unavailable'; END IF;
  SELECT coalesce(max(security_epoch),0)+1 INTO generation FROM kidbot.consent_binding
    WHERE child_id=p_child AND purpose=p_purpose;
  -- guard_binding requires live, matching parent receipt issued after any prior withdrawal.
  INSERT INTO kidbot.consent_binding(id,parent_id,child_id,receipt_id,purpose,security_epoch,effective_at_ms)
    VALUES(new_id,p_parent,p_child,p_receipt,p_purpose,generation,p_now);
  UPDATE kidbot.child_profile SET state='active',version=version+1,
    core_binding_id=CASE WHEN p_purpose='core_play' THEN new_id ELSE core_binding_id END WHERE id=p_child;
  RETURN generation;
END $$;

CREATE FUNCTION kidbot.restrict_parent(p_parent uuid,p_expected bigint,p_state text)
RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE new_epoch bigint;
BEGIN
  IF p_state NOT IN ('locked','recovery_restricted','deleting') THEN RAISE EXCEPTION 'invalid restriction'; END IF;
  UPDATE kidbot.parent_account SET state=p_state WHERE id=p_parent AND version=p_expected
    AND state <> p_state AND state NOT IN ('deleting','deleted') RETURNING security_epoch INTO new_epoch;
  IF NOT FOUND THEN RAISE EXCEPTION 'account version conflict'; END IF;
  RETURN new_epoch;
END $$;
