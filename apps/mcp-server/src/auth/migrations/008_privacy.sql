-- Deletion status and outbox records must survive physical removal of the
-- active account and child rows. These FK targets retain only opaque IDs.
CREATE TABLE kidbot.account_scope (id uuid PRIMARY KEY);
CREATE TABLE kidbot.child_scope (parent_id uuid NOT NULL REFERENCES kidbot.account_scope(id),id uuid PRIMARY KEY,UNIQUE(parent_id,id));
INSERT INTO kidbot.account_scope SELECT id FROM kidbot.parent_account;
INSERT INTO kidbot.child_scope SELECT parent_id,id FROM kidbot.child_profile;
CREATE FUNCTION kidbot.anchor_live_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='parent_account' THEN
    INSERT INTO kidbot.account_scope(id) VALUES(NEW.id);
  ELSE
    INSERT INTO kidbot.child_scope(parent_id,id) VALUES(NEW.parent_id,NEW.id);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER anchor_parent AFTER INSERT ON kidbot.parent_account FOR EACH ROW EXECUTE FUNCTION kidbot.anchor_live_scope();
CREATE TRIGGER anchor_child AFTER INSERT ON kidbot.child_profile FOR EACH ROW EXECUTE FUNCTION kidbot.anchor_live_scope();
CREATE TRIGGER immutable_child_scope BEFORE UPDATE ON kidbot.child_scope FOR EACH ROW EXECUTE FUNCTION kidbot.immutable_row();
ALTER TABLE kidbot.deletion_request DROP CONSTRAINT deletion_request_parent_id_fkey,
  DROP CONSTRAINT deletion_request_parent_id_child_id_fkey,
  ADD FOREIGN KEY(parent_id) REFERENCES kidbot.account_scope(id),
  ADD FOREIGN KEY(parent_id,child_id) REFERENCES kidbot.child_scope(parent_id,id);
ALTER TABLE kidbot.outbox_event DROP CONSTRAINT outbox_event_parent_id_fkey,
  DROP CONSTRAINT outbox_event_parent_id_child_id_fkey,
  ADD FOREIGN KEY(parent_id) REFERENCES kidbot.account_scope(id),
  ADD FOREIGN KEY(parent_id,child_id) REFERENCES kidbot.child_scope(parent_id,id);
CREATE TABLE kidbot.deletion_status_key (
  digest bytea PRIMARY KEY CHECK(octet_length(digest)=32),
  deletion_id uuid NOT NULL REFERENCES kidbot.deletion_request(id),
  expires_at_ms bigint NOT NULL
);
CREATE TABLE kidbot.private_export (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_key uuid NOT NULL,
  notice_id uuid NOT NULL REFERENCES kidbot.notice_version(id),
  parent_id uuid NOT NULL REFERENCES kidbot.parent_account(id),
  child_id uuid,
  FOREIGN KEY(parent_id,child_id) REFERENCES kidbot.child_profile(parent_id,id),
  account_epoch bigint NOT NULL CHECK(account_epoch>0),
  created_at_ms bigint NOT NULL,expires_at_ms bigint NOT NULL CHECK(expires_at_ms>created_at_ms AND expires_at_ms-created_at_ms<=86400000),
  UNIQUE(parent_id,request_key)
);
CREATE TRIGGER immutable_export BEFORE UPDATE ON kidbot.private_export FOR EACH ROW EXECUTE FUNCTION kidbot.immutable_row();
CREATE TABLE kidbot.private_export_scope (
  export_id uuid NOT NULL REFERENCES kidbot.private_export(id) ON DELETE CASCADE,
  child_id uuid NOT NULL,security_epoch bigint NOT NULL CHECK(security_epoch>0),
  PRIMARY KEY(export_id,child_id)
);
CREATE TABLE kidbot.deletion_retry (
  session_hash bytea NOT NULL CHECK(octet_length(session_hash)=32), request_key uuid NOT NULL,
  action_hash bytea NOT NULL CHECK(octet_length(action_hash)=32),request_digest bytea NOT NULL CHECK(octet_length(request_digest)=32),
  deletion_id uuid NOT NULL REFERENCES kidbot.deletion_request(id), expires_at_ms bigint NOT NULL,
  PRIMARY KEY(session_hash,request_key)
);
CREATE TABLE kidbot.restore_checkpoint (
  evidence_digest bytea PRIMARY KEY CHECK(octet_length(evidence_digest)=32),
  applied_at_ms bigint NOT NULL CHECK(applied_at_ms>=0)
);
