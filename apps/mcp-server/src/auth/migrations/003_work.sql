-- All control-plane migrations run in the transaction owned by the migrator.
-- Exact processor approvals are provisioned separately under reviewed policy.
-- No approval or default processor is installed by this migration.
CREATE TABLE kidbot.processor_approval (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notice_id uuid NOT NULL REFERENCES kidbot.notice_version(id),
  purpose text NOT NULL CHECK (purpose IN ('core_play','metadata_history','microphone_input','speech_playback')),
  processor text NOT NULL CHECK (length(processor) BETWEEN 1 AND 200),
  project text NOT NULL CHECK (length(project) BETWEEN 1 AND 200),
  endpoint text NOT NULL CHECK (length(endpoint) BETWEEN 1 AND 200),
  model text NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
  modality text NOT NULL CHECK (length(modality) BETWEEN 1 AND 200),
  evidence_digest bytea NOT NULL CHECK (octet_length(evidence_digest)=32),
  effective_at_ms bigint NOT NULL CHECK (effective_at_ms>=0),
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms>effective_at_ms),
  revoked_at_ms bigint CHECK (revoked_at_ms>=effective_at_ms),
  UNIQUE (id,notice_id,purpose)
);
CREATE UNIQUE INDEX processor_approval_current ON kidbot.processor_approval
  (notice_id,purpose,processor,project,endpoint,model,modality) WHERE revoked_at_ms IS NULL;

CREATE FUNCTION kidbot.guard_processor_approval() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.revoked_at_ms IS NOT NULL OR NEW.revoked_at_ms IS NULL
     OR (to_jsonb(OLD)-'revoked_at_ms') <> (to_jsonb(NEW)-'revoked_at_ms') THEN
    RAISE EXCEPTION 'approval revisions require a new record' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER immutable_approval BEFORE UPDATE ON kidbot.processor_approval
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_processor_approval();

CREATE TABLE kidbot.generation_job (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL,
  child_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  FOREIGN KEY (parent_id,child_id,grant_id,session_id) REFERENCES kidbot.play_session(parent_id,child_id,grant_id,id),
  activity text NOT NULL CHECK (activity IN ('voice','story','coloring','science')),
  purpose text NOT NULL CHECK (purpose IN ('core_play','microphone_input','speech_playback')),
  notice_id uuid NOT NULL,
  processor_approval_id uuid NOT NULL,
  FOREIGN KEY (processor_approval_id,notice_id,purpose) REFERENCES kidbot.processor_approval(id,notice_id,purpose),
  account_epoch bigint NOT NULL CHECK (account_epoch>=0),
  child_epoch bigint NOT NULL CHECK (child_epoch>=0),
  grant_epoch bigint NOT NULL CHECK (grant_epoch>=0),
  core_consent_epoch bigint NOT NULL CHECK (core_consent_epoch>=0),
  purpose_epoch bigint NOT NULL CHECK (purpose_epoch>=0),
  idempotency_key uuid NOT NULL,
  input_digest bytea NOT NULL CHECK (octet_length(input_digest)=32),
  created_at_ms bigint NOT NULL CHECK (created_at_ms>=0),
  deadline_ms bigint NOT NULL CHECK (deadline_ms>created_at_ms),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','cancelled','withheld','failed')),
  version bigint NOT NULL DEFAULT 1 CHECK (version>0),
  UNIQUE (grant_id,idempotency_key),
  UNIQUE (parent_id,child_id,grant_id,id)
);

CREATE TABLE kidbot.private_asset (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL,
  child_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  job_id uuid NOT NULL,
  FOREIGN KEY (parent_id,child_id,grant_id,job_id) REFERENCES kidbot.generation_job(parent_id,child_id,grant_id,id),
  -- The private storage adapter derives its object key from this dedicated random UUID.
  object_key uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  created_at_ms bigint NOT NULL CHECK (created_at_ms>=0),
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms>created_at_ms AND expires_at_ms-created_at_ms<=86400000),
  state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','available','purge_pending','purged'))
);
CREATE TABLE kidbot.history_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL,
  child_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  job_id uuid NOT NULL,
  FOREIGN KEY (parent_id,child_id,grant_id,job_id) REFERENCES kidbot.generation_job(parent_id,child_id,grant_id,id),
  history_consent_epoch bigint NOT NULL CHECK (history_consent_epoch>=0),
  outcome text NOT NULL CHECK (outcome IN ('completed','safety_blocked')),
  created_at_ms bigint NOT NULL CHECK (created_at_ms>=0),
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms>created_at_ms AND expires_at_ms-created_at_ms<=2592000000),
  UNIQUE (job_id,outcome)
);
CREATE INDEX asset_scope ON kidbot.private_asset(parent_id,child_id,state);
CREATE INDEX history_scope ON kidbot.history_event(parent_id,child_id,expires_at_ms);

CREATE TABLE kidbot.deletion_request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL REFERENCES kidbot.parent_account(id),
  child_id uuid,
  FOREIGN KEY (parent_id,child_id) REFERENCES kidbot.child_profile(parent_id,id),
  created_at_ms bigint NOT NULL CHECK (created_at_ms>=0),
  state text NOT NULL DEFAULT 'access_blocked' CHECK (state IN
    ('access_blocked','purging_active','awaiting_processors','awaiting_backup_expiry','completed','restricted_retention','needs_operator')),
  version bigint NOT NULL DEFAULT 1 CHECK (version>0)
);
CREATE UNIQUE INDEX deletion_account_scope ON kidbot.deletion_request(parent_id) WHERE child_id IS NULL;
CREATE UNIQUE INDEX deletion_child_scope ON kidbot.deletion_request(parent_id,child_id) WHERE child_id IS NOT NULL;

-- Independent of the live account/profile FKs so a validated restore journal
-- can outlive purged rows. Snapshot/backup custody belongs to the operator.
CREATE TABLE kidbot.deletion_tombstone (
  deletion_id uuid PRIMARY KEY,
  parent_id uuid NOT NULL,
  child_id uuid,
  security_epoch bigint NOT NULL CHECK (security_epoch>0),
  blocked_at_ms bigint NOT NULL CHECK (blocked_at_ms>=0)
);
CREATE TABLE kidbot.deletion_step (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deletion_id uuid NOT NULL REFERENCES kidbot.deletion_request(id),
  component text NOT NULL CHECK (component IN ('active_store','private_objects','processors','backups','identity')),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','leased','retry_pending','acknowledged','needs_operator','restricted_retention')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
  due_at_ms bigint NOT NULL CHECK (due_at_ms>=0),
  lease_token uuid,
  lease_until_ms bigint,
  evidence_digest bytea CHECK (octet_length(evidence_digest)=32),
  CHECK ((state='leased')=(lease_token IS NOT NULL) AND (state='leased')=(lease_until_ms IS NOT NULL)),
  CHECK ((state='acknowledged')=(evidence_digest IS NOT NULL)),
  UNIQUE (deletion_id,component)
);

CREATE TABLE kidbot.audit_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL,
  child_id uuid,
  target_id uuid NOT NULL,
  actor_kind text NOT NULL CHECK (actor_kind IN ('parent','device','verifier','worker','operator')),
  action text NOT NULL CHECK (action IN ('deletion_requested','consent_verified','consent_rejected','consent_revoked','grant_revoked','account_restricted')),
  security_epoch bigint NOT NULL CHECK (security_epoch>=0),
  created_at_ms bigint NOT NULL CHECK (created_at_ms>=0)
);
CREATE TABLE kidbot.outbox_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid NOT NULL REFERENCES kidbot.parent_account(id),
  child_id uuid,
  FOREIGN KEY (parent_id,child_id) REFERENCES kidbot.child_profile(parent_id,id),
  deletion_id uuid UNIQUE REFERENCES kidbot.deletion_request(id),
  kind text NOT NULL CHECK (kind IN ('deletion_requested','grant_revoked','consent_revoked','history_withdrawn')),
  CHECK ((kind='deletion_requested')=(deletion_id IS NOT NULL)),
  purpose text CHECK (purpose IN ('core_play','metadata_history','microphone_input','speech_playback')),
  CHECK ((kind IN ('consent_revoked','history_withdrawn'))=(purpose IS NOT NULL)),
  security_epoch bigint NOT NULL CHECK (security_epoch>=0),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','leased','delivered')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
  due_at_ms bigint NOT NULL CHECK (due_at_ms>=0),
  lease_token uuid,
  lease_until_ms bigint,
  CHECK ((state='leased')=(lease_token IS NOT NULL) AND (state='leased')=(lease_until_ms IS NOT NULL))
);
CREATE INDEX outbox_ready ON kidbot.outbox_event(due_at_ms,id) WHERE state<>'delivered';
CREATE INDEX deletion_step_ready ON kidbot.deletion_step(due_at_ms,id) WHERE state IN ('pending','leased','retry_pending');

-- The only mutable columns in each work record are listed explicitly in
-- its trigger. Adding another data field cannot silently make it mutable.
CREATE FUNCTION kidbot.guard_work_fields() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(OLD)-coalesce(TG_ARGV,ARRAY[]::text[])) IS DISTINCT FROM (to_jsonb(NEW)-coalesce(TG_ARGV,ARRAY[]::text[])) THEN
    RAISE EXCEPTION 'immutable work record' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER immutable_job BEFORE UPDATE ON kidbot.generation_job
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_work_fields('state','version');
CREATE TRIGGER immutable_asset BEFORE UPDATE ON kidbot.private_asset
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_work_fields('state');
CREATE TRIGGER immutable_history BEFORE UPDATE ON kidbot.history_event
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_work_fields();
CREATE TRIGGER immutable_scope BEFORE UPDATE ON kidbot.deletion_request
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_work_fields('state','version');
CREATE TRIGGER immutable_tombstone BEFORE UPDATE ON kidbot.deletion_tombstone
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_work_fields();
CREATE TRIGGER immutable_audit BEFORE UPDATE ON kidbot.audit_event
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_work_fields();
CREATE TRIGGER immutable_step BEFORE UPDATE ON kidbot.deletion_step
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_work_fields('state','attempts','due_at_ms','lease_token','lease_until_ms','evidence_digest');
CREATE TRIGGER immutable_event BEFORE UPDATE ON kidbot.outbox_event
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_work_fields('state','attempts','due_at_ms','lease_token','lease_until_ms');

CREATE FUNCTION kidbot.guard_deletion_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.deletion_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM kidbot.deletion_request r WHERE r.id=NEW.deletion_id
    AND r.parent_id=NEW.parent_id AND r.child_id IS NOT DISTINCT FROM NEW.child_id
  ) THEN RAISE EXCEPTION 'invalid deletion scope' USING ERRCODE='23503'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER scoped_outbox BEFORE INSERT ON kidbot.outbox_event
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_deletion_scope();

CREATE FUNCTION kidbot.guard_job_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.version <> OLD.version+1 OR NOT (
       (OLD.state='queued' AND NEW.state IN ('running','failed','cancelled'))
    OR (OLD.state='running' AND NEW.state IN ('completed','failed','cancelled','withheld'))
    OR (OLD.state='completed' AND NEW.state='withheld')
  ) THEN RAISE EXCEPTION 'invalid job transition' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_transition BEFORE UPDATE ON kidbot.generation_job
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_job_transition();
CREATE FUNCTION kidbot.guard_asset_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT (
       (OLD.state='reserved' AND NEW.state IN ('available','purge_pending'))
    OR (OLD.state='available' AND NEW.state='purge_pending')
    OR (OLD.state='purge_pending' AND NEW.state='purged')
  ) THEN RAISE EXCEPTION 'invalid asset transition' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER asset_transition BEFORE UPDATE ON kidbot.private_asset
  FOR EACH ROW EXECUTE FUNCTION kidbot.guard_asset_transition();

CREATE FUNCTION kidbot.record_receipt_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO kidbot.audit_event(parent_id,target_id,actor_kind,action,security_epoch,created_at_ms)
    SELECT NEW.parent_id,NEW.id,'verifier',
      CASE WHEN NEW.result='verified' THEN 'consent_verified' ELSE 'consent_rejected' END,
      security_epoch,NEW.accepted_at_ms FROM kidbot.parent_account WHERE id=NEW.parent_id;
  RETURN NEW;
END $$;
CREATE TRIGGER receipt_evidence AFTER INSERT ON kidbot.verification_receipt
  FOR EACH ROW EXECUTE FUNCTION kidbot.record_receipt_evidence();

CREATE FUNCTION kidbot.record_purpose_withdrawal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO kidbot.audit_event(parent_id,child_id,target_id,actor_kind,action,security_epoch,created_at_ms)
    VALUES (NEW.parent_id,NEW.child_id,NEW.id,'parent','consent_revoked',NEW.security_epoch,NEW.ended_at_ms);
  INSERT INTO kidbot.outbox_event(parent_id,child_id,purpose,kind,security_epoch,due_at_ms)
    VALUES (NEW.parent_id,NEW.child_id,NEW.purpose,
      CASE WHEN NEW.purpose='metadata_history' THEN 'history_withdrawn' ELSE 'consent_revoked' END,
      NEW.security_epoch,NEW.ended_at_ms);
  -- The closed binding is already ineligible. Clean up state in this same commit.
  UPDATE kidbot.generation_job SET state=CASE WHEN state='queued' THEN 'cancelled' ELSE 'withheld' END,
    version=version+1 WHERE parent_id=NEW.parent_id AND child_id=NEW.child_id
    AND (NEW.purpose='core_play' OR purpose=NEW.purpose) AND state IN ('queued','running','completed');
  UPDATE kidbot.private_asset a SET state='purge_pending' FROM kidbot.generation_job j
    WHERE a.job_id=j.id AND j.parent_id=NEW.parent_id AND j.child_id=NEW.child_id
    AND (NEW.purpose='core_play' OR j.purpose=NEW.purpose) AND a.state IN ('reserved','available');
  IF NEW.purpose='core_play' THEN
    UPDATE kidbot.device_grant SET state='revoked',version=version+1,security_epoch=security_epoch+1,
      revoked_at_ms=greatest(issued_at_ms,NEW.ended_at_ms)
      WHERE parent_id=NEW.parent_id AND child_id=NEW.child_id AND state='active';
    UPDATE kidbot.play_session SET state='revoked'
      WHERE parent_id=NEW.parent_id AND child_id=NEW.child_id AND state='active';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER purpose_withdrawn AFTER UPDATE OF ended_at_ms ON kidbot.consent_binding
  FOR EACH ROW WHEN (OLD.ended_at_ms IS NULL AND NEW.ended_at_ms IS NOT NULL)
  EXECUTE FUNCTION kidbot.record_purpose_withdrawal();
