import type { Pool, PoolClient } from 'pg';
import { withControlTransaction } from './controlStore.js';

type Reader = Pool | PoolClient;
type Activity = 'voice' | 'story' | 'coloring' | 'science';
export interface ProcessorTarget {
  readonly processor: string;
  readonly project: string;
  readonly endpoint: string;
  readonly model: string;
  readonly modality: string;
}

/** Database primitives for trusted callers. The BFF must authenticate the
 * session, select the operation and actual processor, and run childPolicy.
 * No HTTP request may supply the resolved owner, epochs or processor target.
 */
type ApprovalWindow = { id: string; effective_at_ms: string; expires_at_ms: string };
function approvalAt(approval: ApprovalWindow | undefined, nowMs: number): string | null {
  return approval && nowMs >= Number(approval.effective_at_ms) && nowMs < Number(approval.expires_at_ms)
    ? approval.id
    : null;
}
async function lockProcessorApproval(
  reader: Reader,
  noticeId: string,
  purpose: string,
  target: ProcessorTarget,
) {
  const result = await reader.query<ApprovalWindow>(
    `
    SELECT id,effective_at_ms,expires_at_ms FROM kidbot.processor_approval
    WHERE notice_id=$1 AND purpose=$2 AND processor=$3 AND project=$4
      AND endpoint=$5 AND model=$6 AND modality=$7
      AND revoked_at_ms IS NULL FOR SHARE`,
    [noticeId, purpose, target.processor, target.project, target.endpoint, target.model, target.modality],
  );
  return result.rows[0];
}

export async function findProcessorApproval(
  reader: Reader,
  noticeId: string,
  purpose: string,
  target: ProcessorTarget,
  clock: () => number = Date.now,
): Promise<string | null> {
  const approval = await lockProcessorApproval(reader, noticeId, purpose, target);
  return approvalAt(approval, clock());
}

interface WorkScope {
  readonly parentId: string;
  readonly childId: string;
  readonly grantId: string;
  readonly sessionId: string;
}
interface Admission extends WorkScope {
  readonly activity: Activity;
  readonly purpose: 'core_play';
  readonly idempotencyKey: string;
  /** Keyed digest of the canonical, validated activity input. */
  readonly inputDigest: Buffer;
  readonly processor: ProcessorTarget;
  readonly deadlineMs: number;
}

interface Epochs {
  account_epoch: string;
  child_epoch: string;
  grant_epoch: string;
  core_consent_epoch: string;
  notice_id: string;
}
async function lockWorkScope(client: PoolClient, scope: WorkScope): Promise<string | null> {
  // The trusted clock is sampled only after mutable authority, job and processor
  // locks have been obtained. A wait for another process must consume lifetime.
  await client.query('SELECT id FROM kidbot.parent_account WHERE id=$1 FOR UPDATE', [scope.parentId]);
  const rows = await client.query<{ notice_id: string }>(
    `
    SELECT n.notice_id FROM kidbot.parent_account p
    JOIN kidbot.current_notice n ON n.jurisdiction=p.jurisdiction
    JOIN kidbot.child_profile c ON c.parent_id=p.id AND c.id=$2
    JOIN kidbot.device_grant g ON g.parent_id=p.id AND g.child_id=c.id AND g.id=$3
    JOIN kidbot.play_session s ON s.parent_id=p.id AND s.child_id=c.id AND s.grant_id=g.id AND s.id=$4
    WHERE p.id=$1 FOR SHARE OF n,c,g,s`,
    [scope.parentId, scope.childId, scope.grantId, scope.sessionId],
  );
  return rows.rows[0]?.notice_id ?? null;
}
async function coreEvidence(client: PoolClient, scope: WorkScope, nowMs: number): Promise<Epochs | null> {
  const result = await client.query<Epochs>(
    `
    SELECT p.security_epoch AS account_epoch,c.security_epoch AS child_epoch,
           g.security_epoch AS grant_epoch,core.security_epoch AS core_consent_epoch,core.notice_id
    FROM kidbot.parent_account p
    JOIN kidbot.child_profile c ON c.parent_id=p.id AND c.id=$2
    JOIN kidbot.device_grant g ON g.parent_id=p.id AND g.child_id=c.id AND g.id=$3
    JOIN kidbot.play_session s ON s.parent_id=p.id AND s.child_id=c.id AND s.grant_id=g.id AND s.id=$4
    CROSS JOIN LATERAL kidbot.effective_child_consent(p.id,c.id,'core_play',$5) core
    WHERE p.id=$1 AND p.state='active' AND c.state='active' AND g.state='active' AND s.state='active'
      AND g.issued_at_ms <= $5 AND $5 < g.expires_at_ms AND $5 < g.inactivity_expires_at_ms
      AND s.issued_at_ms <= $5 AND $5 < s.expires_at_ms
      AND g.account_epoch=p.security_epoch AND s.account_epoch=p.security_epoch
      AND g.child_epoch=c.security_epoch AND s.child_epoch=c.security_epoch
      AND g.core_consent_epoch=core.security_epoch AND s.core_consent_epoch=core.security_epoch
      AND s.grant_epoch=g.security_epoch
    `,
    [scope.parentId, scope.childId, scope.grantId, scope.sessionId, nowMs],
  );
  return result.rows[0] ?? null;
}

export async function admitControlJob(
  pool: Pool,
  request: Admission,
  clock: () => number = Date.now,
): Promise<string> {
  return withControlTransaction(pool, (client) => recordControlJob(client, request, clock));
}
export async function recordControlJob(
  client: PoolClient,
  request: Admission,
  clock: () => number,
): Promise<string> {
  if (request.purpose !== 'core_play') throw new Error('work unavailable');
  const noticeId = await lockWorkScope(client, request);
  if (!noticeId) throw new Error('work unavailable');
  const target = await lockProcessorApproval(client, noticeId, request.purpose, request.processor);
  const nowMs = clock();
  const approval = approvalAt(target, nowMs);
  if (!approval || request.deadlineMs <= nowMs) throw new Error('work unavailable');
  const evidence = await coreEvidence(client, request, nowMs);
  if (!evidence || evidence.notice_id !== noticeId) throw new Error('work unavailable');
  const existing = await client.query<{ id: string }>(
    `
      SELECT id FROM kidbot.generation_job WHERE grant_id=$1 AND idempotency_key=$2
        AND activity=$3 AND input_digest=$4 AND processor_approval_id=$5 AND notice_id=$6
        AND account_epoch=$7 AND child_epoch=$8 AND grant_epoch=$9 AND core_consent_epoch=$10
        AND state IN ('queued','running','completed','failed') AND created_at_ms>$11-86400000::bigint`,
    [
      request.grantId,
      request.idempotencyKey,
      request.activity,
      request.inputDigest,
      approval,
      evidence.notice_id,
      evidence.account_epoch,
      evidence.child_epoch,
      evidence.grant_epoch,
      evidence.core_consent_epoch,
      nowMs,
    ],
  );
  if (existing.rows[0]) return existing.rows[0].id;
  const result = await client.query<{ id: string }>(
    `
      INSERT INTO kidbot.generation_job (parent_id,child_id,grant_id,session_id,activity,purpose,
        notice_id,processor_approval_id,account_epoch,child_epoch,grant_epoch,core_consent_epoch,
        purpose_epoch,idempotency_key,input_digest,created_at_ms,deadline_ms)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,$13,$14,$15,$16)
      ON CONFLICT (grant_id,idempotency_key) DO NOTHING RETURNING id`,
    [
      request.parentId,
      request.childId,
      request.grantId,
      request.sessionId,
      request.activity,
      request.purpose,
      evidence.notice_id,
      approval,
      evidence.account_epoch,
      evidence.child_epoch,
      evidence.grant_epoch,
      evidence.core_consent_epoch,
      request.idempotencyKey,
      request.inputDigest,
      nowMs,
      request.deadlineMs,
    ],
  );
  if (!result.rows[0]) throw new Error('idempotency conflict');
  return result.rows[0].id;
}

/** The job ID here comes from the trusted worker assignment. No child selector
 * or service credential may directly invoke a provider, commit, or release content.
 */
export async function advanceControlJob(
  pool: Pool,
  jobId: string,
  from: 'queued' | 'running',
  to: 'running' | 'completed',
  clock: () => number = Date.now,
): Promise<boolean> {
  if (!((from === 'queued' && to === 'running') || (from === 'running' && to === 'completed'))) return false;
  return withControlTransaction(pool, async (client) => {
    const lookup = await client.query<WorkScope>(
      `
      SELECT parent_id AS "parentId",child_id AS "childId",grant_id AS "grantId",session_id AS "sessionId"
      FROM kidbot.generation_job WHERE id=$1 AND state=$2`,
      [jobId, from],
    );
    const scope = lookup.rows[0];
    if (!scope) return false;
    const noticeId = await lockWorkScope(client, scope);
    if (!noticeId) return false;
    const matched = await client.query(
      `
      SELECT j.id FROM kidbot.generation_job j JOIN kidbot.processor_approval a ON a.id=j.processor_approval_id
      WHERE j.id=$1 AND j.state=$2 AND a.notice_id=$3 FOR UPDATE OF j FOR SHARE OF a`,
      [jobId, from, noticeId],
    );
    if (matched.rowCount !== 1) return false;
    const nowMs = clock();
    const evidence = await coreEvidence(client, scope, nowMs);
    if (!evidence) return false;
    const result = await client.query(
      `
      WITH approved AS (
        SELECT a.id FROM kidbot.processor_approval a JOIN kidbot.generation_job j ON j.processor_approval_id=a.id
        WHERE j.id=$1 AND a.notice_id=$5 AND a.purpose='core_play' AND a.revoked_at_ms IS NULL
          AND a.effective_at_ms<=$4 AND $4<a.expires_at_ms FOR SHARE OF a
      )
      UPDATE kidbot.generation_job j SET state=$3,version=j.version+1 FROM approved
      WHERE j.id=$1 AND j.state=$2 AND j.processor_approval_id=approved.id AND j.notice_id=$5
        AND j.account_epoch=$6 AND j.child_epoch=$7 AND j.grant_epoch=$8 AND j.core_consent_epoch=$9
        AND j.purpose_epoch=$9 AND j.created_at_ms<=$4 AND $4<j.deadline_ms RETURNING j.id`,
      [
        jobId,
        from,
        to,
        nowMs,
        evidence.notice_id,
        evidence.account_epoch,
        evidence.child_epoch,
        evidence.grant_epoch,
        evidence.core_consent_epoch,
      ],
    );
    return result.rowCount === 1;
  });
}

interface DeletionScope {
  /** Authenticated owning parent, never an inbound selector. */
  readonly parentId: string;
  readonly childId: string | null;
  readonly expectedVersion: number;
}

/** Caller supplies a transaction-scoped client immediately after consuming
 * exact-action reauthentication. The proof, denial, epoch, inventory, tombstone
 * and wake-up commit or roll back together.
 */
export async function recordDeletion(
  client: PoolClient,
  scope: DeletionScope,
  nowMs: number,
): Promise<string> {
  const { parentId, childId, expectedVersion } = scope;
  const parent = await client.query<{ state: string }>(
    'SELECT state FROM kidbot.parent_account WHERE id=$1 FOR UPDATE',
    [parentId],
  );
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM kidbot.deletion_request
      WHERE parent_id=$1 AND child_id IS NOT DISTINCT FROM $2`,
    [parentId, childId],
  );
  if (existing.rows[0]) return existing.rows[0].id;
  if (parent.rows[0]?.state !== 'active') throw new Error('scope unavailable');
  const updating =
    childId === null
      ? client.query<{ security_epoch: string }>(
          `UPDATE kidbot.parent_account SET state='deleting',
        security_epoch=security_epoch+1,version=version+1 WHERE id=$1 AND version=$2 RETURNING security_epoch`,
          [parentId, expectedVersion],
        )
      : client.query<{ security_epoch: string }>(
          `UPDATE kidbot.child_profile SET state='deleting',
        security_epoch=security_epoch+1,version=version+1 WHERE parent_id=$1 AND id=$2 AND version=$3
        AND state NOT IN ('deleting','deleted') RETURNING security_epoch`,
          [parentId, childId, expectedVersion],
        );
  const [blocked] = (await updating).rows;
  if (!blocked) throw new Error('scope unavailable');
  const result = await client.query<{ id: string }>(
    `INSERT INTO kidbot.deletion_request(parent_id,child_id,created_at_ms)
      VALUES ($1,$2,$3) RETURNING id`,
    [parentId, childId, nowMs],
  );
  const id = result.rows[0]!.id;
  await client.query(
    `INSERT INTO kidbot.deletion_tombstone(deletion_id,parent_id,child_id,security_epoch,blocked_at_ms)
      VALUES ($1,$2,$3,$4,$5)`,
    [id, parentId, childId, blocked.security_epoch, nowMs],
  );
  const components = ['active_store', 'private_objects', 'processors', 'backups'];
  if (childId === null) components.push('identity');
  await client.query(
    `INSERT INTO kidbot.deletion_step(deletion_id,component,due_at_ms)
      SELECT $1,component,$2 FROM unnest($3::text[]) AS component`,
    [id, nowMs, components],
  );
  await client.query(
    `UPDATE kidbot.generation_job SET state=CASE WHEN state='queued' THEN 'cancelled' ELSE 'withheld' END,
      version=version+1 WHERE parent_id=$1 AND ($2::uuid IS NULL OR child_id=$2)
      AND state IN ('queued','running','completed')`,
    [parentId, childId],
  );
  await client.query(
    `UPDATE kidbot.private_asset SET state='purge_pending' WHERE parent_id=$1
      AND ($2::uuid IS NULL OR child_id=$2) AND state IN ('reserved','available')`,
    [parentId, childId],
  );
  await client.query(
    `INSERT INTO kidbot.audit_event(parent_id,child_id,target_id,actor_kind,action,security_epoch,created_at_ms)
      VALUES ($1,$2,$3,'parent','deletion_requested',$4,$5)`,
    [parentId, childId, id, blocked.security_epoch, nowMs],
  );
  await client.query(
    `INSERT INTO kidbot.outbox_event(parent_id,child_id,kind,security_epoch,due_at_ms,deletion_id)
      VALUES ($1,$2,'deletion_requested',$3,$4,$5)`,
    [parentId, childId, blocked.security_epoch, nowMs, id],
  );
  return id;
}

export interface ControlEventLease {
  readonly id: string;
  readonly token: string;
  readonly kind: string;
  readonly purpose: string | null;
  readonly deletionId: string | null;
  readonly parentId: string;
  readonly childId: string | null;
}
export async function claimControlEvent(
  pool: Pool,
  nowMs: number,
  leaseMs: number,
): Promise<ControlEventLease | null> {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 300_000)
    throw new Error('invalid lease duration');
  const result = await pool.query<ControlEventLease>(
    `
    WITH candidate AS (
      SELECT id FROM kidbot.outbox_event WHERE (state='pending' AND due_at_ms<=$1)
        OR (state='leased' AND lease_until_ms<=$1)
      ORDER BY due_at_ms,id FOR UPDATE SKIP LOCKED LIMIT 1
    )
    UPDATE kidbot.outbox_event e SET state='leased',attempts=e.attempts+1,lease_token=gen_random_uuid(),lease_until_ms=$2
    FROM candidate WHERE e.id=candidate.id RETURNING e.id,e.lease_token AS token,e.kind,e.purpose,e.deletion_id AS "deletionId",
      e.parent_id AS "parentId",e.child_id AS "childId"`,
    [nowMs, nowMs + leaseMs],
  );
  return result.rows[0] ?? null;
}

export async function finishControlEvent(
  pool: Pool,
  lease: ControlEventLease,
  nowMs: number,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE kidbot.outbox_event SET state='delivered',lease_token=NULL,lease_until_ms=NULL
    WHERE id=$1 AND lease_token=$2 AND state='leased' AND $3<lease_until_ms`,
    [lease.id, lease.token, nowMs],
  );
  return result.rowCount === 1;
}
export async function retryControlEvent(
  pool: Pool,
  lease: ControlEventLease,
  nowMs: number,
  delayMs: number,
): Promise<boolean> {
  if (!Number.isSafeInteger(delayMs) || delayMs < 1 || delayMs > 21_600_000)
    throw new Error('invalid retry delay');
  const result = await pool.query(
    `UPDATE kidbot.outbox_event SET state='pending',due_at_ms=$4,lease_token=NULL,lease_until_ms=NULL
    WHERE id=$1 AND lease_token=$2 AND state='leased' AND $3<lease_until_ms`,
    [lease.id, lease.token, nowMs, nowMs + delayMs],
  );
  return result.rowCount === 1;
}
