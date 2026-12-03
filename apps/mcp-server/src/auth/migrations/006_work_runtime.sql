-- No release policies, tenants, credentials or content are inserted.
CREATE TABLE kidbot.retention_policy (
  notice_id uuid PRIMARY KEY REFERENCES kidbot.notice_version(id),
  evidence_digest bytea NOT NULL CHECK (octet_length(evidence_digest)=32),
  valid_from_ms bigint NOT NULL CHECK (valid_from_ms>=0),
  valid_until_ms bigint NOT NULL CHECK (valid_until_ms>valid_from_ms),
  output_lifetime_ms bigint NOT NULL DEFAULT 86400000 CHECK (output_lifetime_ms>0 AND output_lifetime_ms<=86400000),
  history_lifetime_ms bigint NOT NULL DEFAULT 2592000000 CHECK (history_lifetime_ms>0 AND history_lifetime_ms<=2592000000)
);
CREATE TRIGGER immutable_retention BEFORE UPDATE ON kidbot.retention_policy
  FOR EACH ROW EXECUTE FUNCTION kidbot.immutable_row();

-- Each issued session snapshots optional purposes. Withdrawal immediately
-- overrides the snapshot. Enabling an additional purpose requires fresh renewal.
CREATE TABLE kidbot.play_purpose_snapshot (
  session_id uuid NOT NULL REFERENCES kidbot.play_session(id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK(purpose IN ('metadata_history','microphone_input','speech_playback')),
  security_epoch bigint NOT NULL CHECK (security_epoch>0),
  PRIMARY KEY(session_id,purpose)
);
CREATE FUNCTION kidbot.snapshot_play_purposes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO kidbot.play_purpose_snapshot(session_id,purpose,security_epoch)
    SELECT NEW.id,p.purpose,e.security_epoch
    FROM unnest(ARRAY['metadata_history','microphone_input','speech_playback']) p(purpose)
    CROSS JOIN LATERAL kidbot.effective_child_consent(NEW.parent_id,NEW.child_id,p.purpose,NEW.issued_at_ms) e;
  RETURN NEW;
END $$;
CREATE TRIGGER snapshot_session AFTER INSERT ON kidbot.play_session
  FOR EACH ROW EXECUTE FUNCTION kidbot.snapshot_play_purposes();
CREATE TRIGGER immutable_snapshot BEFORE UPDATE ON kidbot.play_purpose_snapshot FOR EACH ROW EXECUTE FUNCTION kidbot.immutable_row();

CREATE TABLE kidbot.job_execution (
  job_id uuid PRIMARY KEY REFERENCES kidbot.generation_job(id) ON DELETE CASCADE,
  instance_id uuid NOT NULL,
  ticket_hash bytea NOT NULL UNIQUE CHECK (octet_length(ticket_hash)=32),
  history_epoch bigint CHECK(history_epoch>0)
);
CREATE TABLE kidbot.job_result (
  job_id uuid PRIMARY KEY REFERENCES kidbot.generation_job(id) ON DELETE CASCADE,
  result jsonb NOT NULL CHECK(jsonb_typeof(result)='object' AND octet_length(result::text)<=262144),
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms>=0)
);
CREATE TABLE kidbot.private_asset_bytes (
  asset_id uuid PRIMARY KEY REFERENCES kidbot.private_asset(id) ON DELETE CASCADE,
  png bytea NOT NULL CHECK(octet_length(png) BETWEEN 8 AND 2500000 AND substring(png from 1 for 8)=decode('89504e470d0a1a0a','hex'))
);
CREATE TRIGGER immutable_result BEFORE UPDATE ON kidbot.job_result FOR EACH ROW EXECUTE FUNCTION kidbot.immutable_row();
CREATE TRIGGER immutable_bytes BEFORE UPDATE ON kidbot.private_asset_bytes FOR EACH ROW EXECUTE FUNCTION kidbot.immutable_row();
-- A renewed or replaced processor approval cannot revive work admitted under
-- the superseded approval, even when every target field is identical.
CREATE TABLE kidbot.job_processor_scope (
  job_id uuid NOT NULL REFERENCES kidbot.generation_job(id) ON DELETE CASCADE,
  stage text NOT NULL CHECK(stage IN ('execute','moderate-text','generate-text','generate-image','moderate-image','asset','history')),
  approval_id uuid NOT NULL REFERENCES kidbot.processor_approval(id),
  PRIMARY KEY(job_id,stage)
);
CREATE TRIGGER immutable_job_processor_scope BEFORE UPDATE ON kidbot.job_processor_scope FOR EACH ROW EXECUTE FUNCTION kidbot.immutable_row();
-- Commit revocation and work denial together. Old results cannot become
-- deliverable after re-consent, even if cleanup workers are offline.
CREATE FUNCTION kidbot.fence_revoked_work() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind='grant_revoked' OR (NEW.kind='consent_revoked' AND NEW.purpose='core_play') THEN
    UPDATE kidbot.generation_job j
      SET state=CASE WHEN state='queued' THEN 'cancelled' ELSE 'withheld' END, version=version+1
      WHERE j.parent_id=NEW.parent_id AND j.child_id=NEW.child_id
        AND ((NEW.kind='grant_revoked' AND j.grant_id=NEW.grant_id AND j.grant_epoch<=NEW.security_epoch)
          OR (NEW.kind='consent_revoked' AND j.core_consent_epoch<=NEW.security_epoch))
        AND j.state IN ('queued','running','completed');
    UPDATE kidbot.private_asset a SET state='purge_pending' FROM kidbot.generation_job j
      WHERE a.job_id=j.id AND j.parent_id=NEW.parent_id AND j.child_id=NEW.child_id
        AND j.state='withheld' AND a.state IN ('reserved','available');
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fence_work AFTER INSERT ON kidbot.outbox_event FOR EACH ROW EXECUTE FUNCTION kidbot.fence_revoked_work();
