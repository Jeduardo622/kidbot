import { createHash, randomInt, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { requireServingPermission } from './restoreGate.js';
import { ControlError } from './controlHttp.js';
import { withControlTransaction } from './controlStore.js';
import { claimControlEvent, finishControlEvent, retryControlEvent } from './controlWork.js';

export type PrivacyComponent = 'active_store' | 'private_objects' | 'processors' | 'identity' | 'backups';
interface Scope {
  deletionId: string;
  parentId: string;
  childId: string | null;
  component: PrivacyComponent;
}
interface Step extends Scope {
  id: string;
  token: string;
  attempts: number;
}
export interface ScopedCleanupEvidence extends Scope {
  outcome: 'confirmed' | 'absent' | 'unknown' | 'restricted_retention';
  evidence: Buffer;
}
type ExternalAdapter = (scope: Scope) => Promise<ScopedCleanupEvidence>;
export interface PrivacyWorkerOptions {
  attestStoreReady: () => Promise<boolean>;
  pool: Pool;
  now: () => number;
  processor?: ExternalAdapter;
  identity?: ExternalAdapter;
  backups?: ExternalAdapter;
}
const evidence = (fields: unknown) => createHash('sha256').update(JSON.stringify(fields)).digest();
const condition = 'parent_id=$1 AND ($2::uuid IS NULL OR child_id=$2)';
async function requireBlockedScope(c: PoolClient, s: Scope) {
  // The claimed deletion record supplies every identifier used below. No key
  // from a callback, object listing, status receipt or browser is used for deletion.
  await c.query('SELECT id FROM kidbot.parent_account WHERE id=$1 FOR UPDATE', [s.parentId]);
  const row = (await c.query('SELECT state FROM kidbot.parent_account WHERE id=$1', [s.parentId])).rows[0];
  if (s.childId === null && row && row.state !== 'deleting') throw new Error('Account is not blocked');
  if (s.childId !== null) {
    const child = (
      await c.query('SELECT parent_id,state FROM kidbot.child_profile WHERE id=$1 FOR UPDATE', [s.childId])
    ).rows[0];
    if (child && (child.parent_id !== s.parentId || child.state !== 'deleting'))
      throw new Error('Profile is not blocked');
  }
}
async function purgeActive(c: PoolClient, s: Scope) {
  const params = [s.parentId, s.childId];
  await requireBlockedScope(c, s);
  const counts: Record<string, number> = {};
  await c.query(
    'DELETE FROM kidbot.private_export WHERE parent_id=$1 AND ($2::uuid IS NULL OR child_id=$2 OR child_id IS NULL)',
    params,
  );
  await c.query(
    'DELETE FROM kidbot.device_delivery WHERE grant_id IN (SELECT id FROM kidbot.device_grant WHERE ' +
      condition +
      ')',
    params,
  );
  await c.query('DELETE FROM kidbot.outbox_event WHERE ' + condition + ' AND grant_id IS NOT NULL', params);
  for (const table of ['history_event', 'private_asset', 'generation_job', 'play_session', 'device_grant']) {
    counts[table] =
      (await c.query('DELETE FROM kidbot.' + table + ' WHERE ' + condition, params)).rowCount ?? 0;
  }
  await c.query(
    'DELETE FROM kidbot.activation_handoff WHERE activation_id IN (SELECT id FROM kidbot.activation WHERE ' +
      condition +
      ')',
    params,
  );
  await c.query('DELETE FROM kidbot.activation WHERE ' + condition, params);
  await c.query('DELETE FROM kidbot.consent_binding WHERE ' + condition, params);
  counts.profiles =
    (
      await c.query(
        'DELETE FROM kidbot.child_profile WHERE parent_id=$1 AND ($2::uuid IS NULL OR id=$2)',
        params,
      )
    ).rowCount ?? 0;
  if (s.childId === null) {
    await c.query(
      'DELETE FROM kidbot.verification_dispatch WHERE attempt_id IN (SELECT id FROM kidbot.consent_attempt WHERE parent_id=$1)',
      [s.parentId],
    );
    for (const table of [
      'activation_review',
      'parent_login',
      'parent_mail',
      'parent_factor_operation',
      'parent_contact_change',
      'parent_mutation',
      'notice_acknowledgement',
      'action_proof',
      'recovery_attempt',
      'recovery_code',
      'verification_receipt',
      'consent_attempt',
      'parent_session',
      'parent_identity',
    ]) {
      await c.query('DELETE FROM kidbot.' + table + ' WHERE parent_id=$1', [s.parentId]);
    }
    counts.accounts =
      (await c.query('DELETE FROM kidbot.parent_account WHERE id=$1', [s.parentId])).rowCount ?? 0;
  }
  const remaining = await c.query(
    'SELECT id FROM kidbot.child_profile WHERE parent_id=$1 AND ($2::uuid IS NULL OR id=$2) LIMIT 1',
    params,
  );
  if (remaining.rowCount) throw new Error('Scoped active inventory remains');
  return evidence([s, 'active inventory empty', counts]);
}

async function refreshProgress(c: PoolClient, deletionId: string) {
  // Serialize different components' completion updates. A delivery of an
  // outbox event alone has no effect on request completion.
  await c.query('SELECT id FROM kidbot.deletion_request WHERE id=$1 FOR UPDATE', [deletionId]);
  const steps = (
    await c.query('SELECT component,state FROM kidbot.deletion_step WHERE deletion_id=$1', [deletionId])
  ).rows;
  const pending = steps.filter((s) => s.state !== 'acknowledged');
  let status = 'completed';
  if (pending.some((s) => s.state === 'restricted_retention')) status = 'restricted_retention';
  else if (pending.some((s) => s.state === 'needs_operator')) status = 'needs_operator';
  else if (pending.some((s) => ['private_objects', 'active_store'].includes(s.component)))
    status = 'purging_active';
  else if (pending.some((s) => s.component !== 'backups')) status = 'awaiting_processors';
  else if (pending.length) status = 'awaiting_backup_expiry';
  await c.query('UPDATE kidbot.deletion_request SET state=$2,version=version+1 WHERE id=$1 AND state<>$2', [
    deletionId,
    status,
  ]);
}

export function createPrivacyWorker(o: PrivacyWorkerOptions) {
  const { pool, now } = o;
  const guard = () => requireServingPermission(o.attestStoreReady);
  const adapters = { processors: o.processor, identity: o.identity, backups: o.backups };
  const available = [
    'private_objects',
    'active_store',
    ...Object.entries(adapters)
      .filter(([, v]) => !!v)
      .map(([k]) => k),
  ];
  const claim = async () => {
    await guard();
    const time = now();
    return (
      await pool.query<Step>(
        `WITH candidate AS (
      SELECT s.id FROM kidbot.deletion_step s WHERE s.component=ANY($1::text[]) AND
        ((s.state IN ('pending','retry_pending') AND s.due_at_ms<=$2) OR (s.state='leased' AND s.lease_until_ms<=$2))
        AND (s.component<>'active_store' OR NOT EXISTS(SELECT 1 FROM kidbot.deletion_step d WHERE d.deletion_id=s.deletion_id
          AND d.component IN ('private_objects','identity') AND d.state<>'acknowledged'))
        AND (s.component<>'backups' OR NOT EXISTS(SELECT 1 FROM kidbot.deletion_step d WHERE d.deletion_id=s.deletion_id
          AND d.component<>'backups' AND d.state<>'acknowledged'))
      ORDER BY s.due_at_ms,s.id FOR UPDATE SKIP LOCKED LIMIT 1)
      UPDATE kidbot.deletion_step s SET state='leased',attempts=s.attempts+1,lease_token=gen_random_uuid(),lease_until_ms=$3
      FROM candidate, kidbot.deletion_request r WHERE s.id=candidate.id AND r.id=s.deletion_id
      RETURNING s.id,s.lease_token token,s.attempts,r.id "deletionId",r.parent_id "parentId",r.child_id "childId",s.component`,
        [available, time, time + 60000],
      )
    ).rows[0];
  };
  async function runStep() {
    const step = await claim();
    if (!step) return false;
    const scope: Scope = {
      parentId: step.parentId,
      childId: step.childId,
      deletionId: step.deletionId,
      component: step.component,
    };
    try {
      let outcome: ScopedCleanupEvidence | undefined;
      if (step.component !== 'private_objects' && step.component !== 'active_store') {
        await guard();
        outcome = await adapters[step.component]!(scope);
        if (
          !outcome ||
          outcome.deletionId !== scope.deletionId ||
          outcome.parentId !== scope.parentId ||
          outcome.childId !== scope.childId ||
          outcome.component !== scope.component ||
          !Buffer.isBuffer(outcome.evidence) ||
          outcome.evidence.length !== 32 ||
          !['confirmed', 'absent', 'restricted_retention'].includes(outcome.outcome)
        )
          throw new Error('Unreconciled external outcome');
      }
      await withControlTransaction(pool, async (c) => {
        // Recheck the current lease under lock both before scoped side effects and
        // at the completion point. External actions may have finished after a lease loss.
        const owned = await c.query(
          "SELECT id FROM kidbot.deletion_step WHERE id=$1 AND state='leased' AND lease_token=$2 FOR UPDATE",
          [step.id, step.token],
        );
        if (!owned.rowCount) return;
        const live = await c.query('SELECT id FROM kidbot.deletion_step WHERE id=$1 AND lease_until_ms>$2', [
          step.id,
          now(),
        ]);
        if (!live.rowCount) return;
        await guard();
        let proof: Buffer;
        if (step.component === 'private_objects') {
          await requireBlockedScope(c, scope);
          const args = [step.parentId, step.childId];
          const result = await c.query('DELETE FROM kidbot.private_asset WHERE ' + condition, args);
          const check = await c.query(
            'SELECT id FROM kidbot.private_asset WHERE ' + condition + ' LIMIT 1',
            args,
          );
          if (check.rowCount) throw new Error('Scoped object remains');
          proof = evidence([scope, result.rowCount, 'scoped object inventory empty']);
        } else if (step.component === 'active_store') {
          proof = await purgeActive(c, scope);
        } else proof = outcome!.evidence;
        const hold = outcome?.outcome === 'restricted_retention';
        const done = await c.query(
          `UPDATE kidbot.deletion_step SET state=$3,lease_token=NULL,lease_until_ms=NULL,evidence_digest=$4
          WHERE id=$1 AND lease_token=$2 AND lease_until_ms>$5`,
          [step.id, step.token, hold ? 'restricted_retention' : 'acknowledged', hold ? null : proof, now()],
        );
        if (!done.rowCount) throw new Error('Lease expired');
        await refreshProgress(c, step.deletionId);
        await guard();
      });
    } catch (error) {
      if (error instanceof ControlError && error.code === 'policy_unavailable') throw error;
      await guard();
      const time = now(),
        delay = Math.min(21600000, 60000 * 2 ** Math.min(step.attempts - 1, 9));
      await withControlTransaction(pool, async (c) => {
        await c.query(
          `UPDATE kidbot.deletion_step SET state='retry_pending',due_at_ms=$3,lease_token=NULL,lease_until_ms=NULL
          WHERE id=$1 AND lease_token=$2 AND state='leased' AND lease_until_ms>$4`,
          [step.id, step.token, time + delay + randomInt(1 + Math.floor(delay / 5)), time],
        );
        await refreshProgress(c, step.deletionId);
      });
    }
    return true;
  }
  async function runEvent() {
    await guard();
    const e = await claimControlEvent(pool, now(), 60000);
    if (!e) return false;
    try {
      await guard();
      if (e.kind === 'history_withdrawn') {
        // Exclude history written under later, independently consented epochs.
        await pool.query(
          `DELETE FROM kidbot.history_event h USING kidbot.outbox_event o
          WHERE o.id=$1 AND o.lease_token=$2 AND o.state='leased' AND o.lease_until_ms>$3
            AND h.parent_id=o.parent_id AND h.child_id=o.child_id AND h.history_consent_epoch<=o.security_epoch`,
          [e.id, e.token, now()],
        );
      }
      await guard();
      await finishControlEvent(pool, e, now());
    } catch (error) {
      if (error instanceof ControlError && error.code === 'policy_unavailable') throw error;
      await guard();
      await retryControlEvent(pool, e, now(), 60000);
    }
    return true;
  }
  async function expire() {
    await guard();
    const time = now();
    await withControlTransaction(pool, async (c) => {
      await c.query('DELETE FROM kidbot.history_event WHERE expires_at_ms<=$1', [time]);
      await c.query(
        `DELETE FROM kidbot.job_result r USING kidbot.generation_job j WHERE j.id=r.job_id
        AND (r.expires_at_ms<=$1 OR j.state='withheld')`,
        [time],
      );
      await c.query("DELETE FROM kidbot.private_asset WHERE expires_at_ms<=$1 OR state='purge_pending'", [
        time,
      ]);
      await c.query(
        "UPDATE kidbot.generation_job SET state='failed',version=version+1 WHERE state IN ('queued','running') AND deadline_ms<=$1",
        [time],
      );
      await c.query(
        `DELETE FROM kidbot.generation_job j WHERE created_at_ms<=$1::bigint-86400000
        AND state IN ('completed','cancelled','withheld','failed')
        AND NOT EXISTS(SELECT 1 FROM kidbot.private_asset a WHERE a.job_id=j.id)
        AND NOT EXISTS(SELECT 1 FROM kidbot.history_event h WHERE h.job_id=j.id)
        AND NOT EXISTS(SELECT 1 FROM kidbot.job_result r WHERE r.job_id=j.id)`,
        [time],
      );
      await c.query('DELETE FROM kidbot.private_export WHERE expires_at_ms<=$1', [time]);
      await c.query('DELETE FROM kidbot.deletion_status_key WHERE expires_at_ms<=$1', [time]);
      await c.query('DELETE FROM kidbot.deletion_retry WHERE expires_at_ms<=$1', [time]);
      await c.query('SELECT kidbot.purge_pairing_transients($1)', [time]);
      await guard();
    });
  }
  async function drain(limit = 100) {
    for (let i = 0; i < limit && (await runEvent()); i++) {
      /* bounded wake-up batch */
    }
    for (let i = 0; i < limit && (await runStep()); i++) {
      /* bounded component batch */
    }
    await expire();
  }
  return { drain, runStep, expire };
}

const journalSchema = z.array(
  z
    .object({
      parentId: z.string().uuid(),
      childId: z.string().uuid().nullable(),
      securityEpoch: z.number().int().positive().safe(),
      blockedAtMs: z.number().int().nonnegative().safe(),
    })
    .strict(),
);
/** Offline operator operation. The caller must supply the independently
 * authenticated latest deletion journal while both ingresses are disabled.
 * Unknown history never causes this function to activate an account or grant.
 */
export async function reapplyDeletionJournal(pool: Pool, verifiedJournal: unknown, nowMs: number) {
  const journal = journalSchema.parse(verifiedJournal);
  if (journal.some((e) => e.blockedAtMs > nowMs)) throw new Error('Future deletion event');
  const fingerprint = evidence(journal);
  await withControlTransaction(pool, async (c) => {
    await c.query('LOCK TABLE kidbot.parent_account IN ACCESS EXCLUSIVE MODE');
    for (const e of journal) {
      await c.query('INSERT INTO kidbot.account_scope(id) VALUES($1) ON CONFLICT DO NOTHING', [e.parentId]);
      if (e.childId) {
        await c.query('INSERT INTO kidbot.child_scope(parent_id,id) VALUES($1,$2) ON CONFLICT DO NOTHING', [
          e.parentId,
          e.childId,
        ]);
        await c.query(
          "UPDATE kidbot.child_profile SET state='deleting' WHERE parent_id=$1 AND id=$2 AND state NOT IN ('deleting','deleted')",
          [e.parentId, e.childId],
        );
        await c.query(
          'UPDATE kidbot.child_profile SET security_epoch=greatest(security_epoch,$3) WHERE parent_id=$1 AND id=$2',
          [e.parentId, e.childId, e.securityEpoch],
        );
      } else {
        await c.query(
          "UPDATE kidbot.parent_account SET state='deleting' WHERE id=$1 AND state NOT IN ('deleting','deleted')",
          [e.parentId],
        );
        await c.query(
          'UPDATE kidbot.parent_account SET security_epoch=greatest(security_epoch,$2) WHERE id=$1',
          [e.parentId, e.securityEpoch],
        );
      }
      const prior = (
        await c.query(
          'SELECT id FROM kidbot.deletion_request WHERE parent_id=$1 AND child_id IS NOT DISTINCT FROM $2',
          [e.parentId, e.childId],
        )
      ).rows[0];
      if (!prior) {
        const id = randomUUID();
        await c.query(
          'INSERT INTO kidbot.deletion_request(id,parent_id,child_id,created_at_ms) VALUES($1,$2,$3,$4)',
          [id, e.parentId, e.childId, e.blockedAtMs],
        );
        await c.query(
          'INSERT INTO kidbot.deletion_tombstone(deletion_id,parent_id,child_id,security_epoch,blocked_at_ms) VALUES($1,$2,$3,$4,$5)',
          [id, e.parentId, e.childId, e.securityEpoch, e.blockedAtMs],
        );
        const steps = [
          'active_store',
          'private_objects',
          'processors',
          'backups',
          ...(e.childId ? [] : ['identity']),
        ];
        await c.query(
          'INSERT INTO kidbot.deletion_step(deletion_id,component,due_at_ms) SELECT $1,unnest($2::text[]),$3',
          [id, steps, nowMs],
        );
      }
    }
    // A restored snapshot may also predate a recovery/revoke event. Quarantine
    // all other accounts, invalidate all grants, and require fresh consent.
    await c.query(
      "UPDATE kidbot.parent_account SET state='locked',security_epoch=security_epoch+1,consent_generation=consent_generation+1 WHERE state NOT IN ('deleted','deleting','locked')",
    );
    await c.query(
      "UPDATE kidbot.device_grant SET state='revoked',security_epoch=security_epoch+1,version=version+1,revoked_at_ms=greatest(issued_at_ms,$1) WHERE state='active'",
      [nowMs],
    );
    await c.query("UPDATE kidbot.play_session SET state='revoked' WHERE state='active'");
    await c.query(
      "UPDATE kidbot.generation_job SET state=CASE WHEN state='queued' THEN 'cancelled' ELSE 'withheld' END,version=version+1 WHERE state IN ('queued','running','completed')",
    );
    await c.query(
      'INSERT INTO kidbot.restore_checkpoint(evidence_digest,applied_at_ms) VALUES($1,$2) ON CONFLICT DO NOTHING',
      [fingerprint, nowMs],
    );
  });
}
