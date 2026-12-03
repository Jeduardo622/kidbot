-- A notice acknowledgement belongs to the verified adult and the session in which it was displayed.
CREATE TABLE kidbot.notice_acknowledgement (
  parent_id uuid NOT NULL, session_id uuid NOT NULL, notice_id uuid NOT NULL REFERENCES kidbot.notice_version(id),
  acknowledged_at_ms bigint NOT NULL CHECK (acknowledged_at_ms >= 0),
  PRIMARY KEY (session_id, notice_id),
  FOREIGN KEY (parent_id,session_id) REFERENCES kidbot.parent_session(parent_id,id)
);
CREATE TABLE kidbot.parent_mutation (
  parent_id uuid NOT NULL REFERENCES kidbot.parent_account(id), operation text NOT NULL, request_id uuid NOT NULL,
  digest bytea NOT NULL CHECK (octet_length(digest)=32), result_id uuid NOT NULL,
  expires_at_ms bigint NOT NULL, PRIMARY KEY(parent_id,operation,request_id)
);
CREATE TABLE kidbot.verification_dispatch (
  attempt_id uuid PRIMARY KEY REFERENCES kidbot.consent_attempt(id), next_at_ms bigint NOT NULL,
  lease_id uuid, lease_until_ms bigint, delivered_at_ms bigint, last_failure_at_ms bigint,
  CHECK ((lease_id IS NULL) = (lease_until_ms IS NULL))
);

-- A parent may replace obsolete evidence without treating renewal as a new withdrawal.
-- The deferred key requires the successor for this same child and purpose in the same transaction.
ALTER TABLE kidbot.consent_binding ADD COLUMN superseding_receipt_id uuid,
  ADD CHECK (superseding_receipt_id IS NULL OR (ended_at_ms IS NOT NULL AND superseding_receipt_id<>receipt_id)),
  ADD FOREIGN KEY(child_id,purpose,superseding_receipt_id)
    REFERENCES kidbot.consent_binding(child_id,purpose,receipt_id) DEFERRABLE INITIALLY DEFERRED;

-- Both operations close the old binding. Only an explicit withdrawal authorizes
-- the purge, revocation and audit effects in record_purpose_withdrawal().
CREATE OR REPLACE TRIGGER purpose_withdrawn AFTER UPDATE OF ended_at_ms ON kidbot.consent_binding
  FOR EACH ROW WHEN (OLD.ended_at_ms IS NULL AND NEW.ended_at_ms IS NOT NULL AND NEW.superseding_receipt_id IS NULL)
  EXECUTE FUNCTION kidbot.record_purpose_withdrawal();

CREATE OR REPLACE FUNCTION kidbot.guard_binding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE generation bigint; previous_withdrawal bigint; issuance bigint;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (to_jsonb(NEW)-ARRAY['ended_at_ms','superseding_receipt_id']) <>
       (to_jsonb(OLD)-ARRAY['ended_at_ms','superseding_receipt_id']) OR
       OLD.ended_at_ms IS NOT NULL OR NEW.ended_at_ms IS NULL THEN
      RAISE EXCEPTION 'closed consent binding' USING ERRCODE='23514';
    END IF;
    IF NEW.superseding_receipt_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM kidbot.current_account_receipts(OLD.parent_id,NEW.ended_at_ms) r WHERE r.receipt_id=OLD.receipt_id
    ) THEN RAISE EXCEPTION 'existing consent is current'; END IF;
    RETURN NEW;
  END IF;
  PERFORM 1 FROM kidbot.parent_account WHERE id=NEW.parent_id AND state='active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'scope unavailable'; END IF;
  PERFORM 1 FROM kidbot.child_profile WHERE id=NEW.child_id AND parent_id=NEW.parent_id
    AND state IN ('active','suspended') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'profile unavailable'; END IF;
  SELECT r.issued_at_ms INTO issuance FROM kidbot.current_account_receipts(NEW.parent_id,NEW.effective_at_ms) r
    WHERE r.receipt_id=NEW.receipt_id AND NEW.purpose=ANY(r.purposes);
  IF NOT FOUND OR NEW.ended_at_ms IS NOT NULL THEN RAISE EXCEPTION 'consent required'; END IF;
  SELECT coalesce(max(b.security_epoch),0)+1,max(b.ended_at_ms) FILTER(WHERE b.superseding_receipt_id IS NULL)
    INTO generation,previous_withdrawal FROM kidbot.consent_binding b WHERE b.child_id=NEW.child_id AND b.purpose=NEW.purpose;
  IF NEW.security_epoch<>generation OR issuance<=previous_withdrawal THEN RAISE EXCEPTION 'stale consent evidence'; END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION kidbot.child_permissions(p_parent uuid,p_child uuid,p_now bigint,p_issuer text)
RETURNS TABLE(purpose text,state text,epoch bigint,available_receipt_id uuid) LANGUAGE sql STABLE AS $$
  WITH current_receipts AS (
    SELECT r.* FROM kidbot.current_account_receipts(p_parent,p_now) r
    JOIN kidbot.verification_receipt v ON v.id=r.receipt_id AND v.issuer=p_issuer
  )
  SELECT kinds.name, CASE
    WHEN live.receipt_id IS NOT NULL AND live_receipt.receipt_id IS NOT NULL THEN 'verified'
    WHEN latest.id IS NULL THEN 'off' WHEN latest.ended_at_ms IS NOT NULL THEN 'revoked'
    WHEN old.valid_until_ms<=p_now THEN 'expired' WHEN attempt.state='revoked' THEN 'revoked'
    WHEN live_receipt.receipt_id IS NULL THEN 'renewal_required' ELSE 'core_required' END,
    CASE WHEN latest.ended_at_ms IS NULL THEN latest.security_epoch END, candidate.receipt_id
  FROM kidbot.child_profile c
  CROSS JOIN unnest(ARRAY['core_play','metadata_history','microphone_input','speech_playback']) kinds(name)
  LEFT JOIN LATERAL (SELECT b.* FROM kidbot.consent_binding b WHERE b.parent_id=c.parent_id AND b.child_id=c.id
    AND b.purpose=kinds.name ORDER BY b.security_epoch DESC LIMIT 1) latest ON true
  LEFT JOIN kidbot.verification_receipt old ON old.id=latest.receipt_id
  LEFT JOIN kidbot.consent_attempt attempt ON attempt.id=old.attempt_id
  LEFT JOIN current_receipts live_receipt ON live_receipt.receipt_id=latest.receipt_id
  LEFT JOIN LATERAL kidbot.effective_child_consent(p_parent,p_child,kinds.name,p_now) live ON true
  LEFT JOIN LATERAL (SELECT r.receipt_id FROM current_receipts r WHERE kinds.name=ANY(r.purposes)
    AND NOT EXISTS (SELECT 1 FROM kidbot.consent_binding b WHERE b.child_id=c.id AND b.purpose=kinds.name
      AND (b.receipt_id=r.receipt_id OR (b.superseding_receipt_id IS NULL AND b.ended_at_ms>=r.issued_at_ms)))
    ORDER BY r.issued_at_ms DESC,r.receipt_id LIMIT 1) candidate ON true
  WHERE c.id=p_child AND c.parent_id=p_parent
$$;
