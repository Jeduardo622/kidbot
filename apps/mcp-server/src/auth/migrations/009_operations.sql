-- Operator-only aggregation. Use the restricted reporting role for this query.
CREATE FUNCTION kidbot.control_backlog(p_now_ms bigint)
RETURNS TABLE(queue text, pending bigint, overdue bigint, expired_leases bigint, oldest_overdue_ms bigint)
LANGUAGE sql STABLE AS $$
  WITH queues(name) AS (VALUES ('consent_verification'),('deletion'),('outbox'),('play')),
  work(name,due,lease) AS (
    SELECT 'consent_verification', next_at_ms, lease_until_ms FROM kidbot.verification_dispatch
      WHERE delivered_at_ms IS NULL
    UNION ALL
    SELECT 'deletion', due_at_ms, lease_until_ms FROM kidbot.deletion_step
      WHERE state <> 'acknowledged'
    UNION ALL
    SELECT 'outbox', due_at_ms, lease_until_ms FROM kidbot.outbox_event WHERE state <> 'delivered'
    UNION ALL
    SELECT 'play', deadline_ms, NULL::bigint FROM kidbot.generation_job WHERE state IN ('queued','running')
  )
  SELECT q.name, count(w.name), count(*) FILTER (WHERE coalesce(w.lease,w.due) <= p_now_ms),
    count(*) FILTER (WHERE w.lease <= p_now_ms), greatest(0,p_now_ms-min(coalesce(w.lease,w.due)))
  FROM queues q LEFT JOIN work w ON w.name=q.name GROUP BY q.name ORDER BY q.name
$$;
REVOKE ALL ON FUNCTION kidbot.control_backlog(bigint) FROM PUBLIC;
