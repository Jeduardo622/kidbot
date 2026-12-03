-- A parent page entry permit is issued only by an interactive identity callback.
CREATE TABLE kidbot.parent_entry (
  parent_id uuid NOT NULL,
  session_id uuid PRIMARY KEY,
  permit_hash bytea NOT NULL UNIQUE CHECK (octet_length(permit_hash)=32),
  issued_at_ms bigint NOT NULL CHECK (issued_at_ms>=0),
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms>issued_at_ms AND expires_at_ms-issued_at_ms<=120000),
  FOREIGN KEY(parent_id,session_id) REFERENCES kidbot.parent_session(parent_id,id) ON DELETE CASCADE
);
