import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { ControlHttpContext } from './controlHttp.js';
import { withControlTransaction } from './controlStore.js';
import { requireServingPermission } from './restoreGate.js';
import type { ManagedParentOidc } from './parentIdentityOidc.js';
import { blindIndex, openIdentity, sealIdentity, type ParentIdentityKeys } from './parentIdentitySecrets.js';

export type ParentMail =
  | { to: string; kind: 'recovery' | 'contact_verify'; code: string }
  | { to: string; kind: 'restricted' | 'contact_changed' | 'factor_changed' }
  | { to: string; kind: 'consent_notice'; noticeId: string; noticeText: string };
export interface FactorRequest {
  issuer: string;
  subject: string;
  operation: 'add' | 'remove' | 'replace';
  transactionId: string;
}
/** Provider-specific management requires reviewed server-to-server authentication.
 * A browser redirect or newly authenticated unrelated subject cannot confirm enrollment.
 */
export interface ParentFactorAdapter {
  readonly managementUrl: string; // A static HTTPS destination without transaction or credentials.
  begin(request: FactorRequest): Promise<void>;
  confirmed(
    request: FactorRequest,
  ): Promise<(FactorRequest & { verifiedAtMs: number; remainingStrongFactors: number }) | null>;
}
export interface ParentIdentityDependencies extends ControlHttpContext {
  attestStoreReady: () => Promise<boolean>;
  oidc: ManagedParentOidc;
  identityKeys: ParentIdentityKeys;
  jurisdiction: string;
  mail: {
    deliver(idempotencyKey: string, message: ParentMail, signal: AbortSignal): Promise<void>;
  };
  factors?: ParentFactorAdapter;
}
export const normalizedContact = (email: string): string => email.trim().toLowerCase();
/** The caller holds the account lock and has verified the original subject or restricted recovery principal. */
export async function finishConfirmedRecovery(
  client: PoolClient,
  parentId: string,
  eligibleBy: number,
  now: number,
) {
  const {
    rows: [attempt],
  } = await client.query(
    `SELECT a.id FROM kidbot.recovery_attempt a
    JOIN kidbot.parent_account p ON p.id=a.parent_id WHERE p.id=$1 AND p.state='recovery_restricted'
    AND a.state='cooling' AND a.security_epoch+1=p.security_epoch AND a.cooling_until_ms <= $2 FOR UPDATE OF a`,
    [parentId, eligibleBy],
  );
  if (!attempt) return false;
  await client.query("UPDATE kidbot.parent_account SET state='active',auth_not_before_ms=$2 WHERE id=$1", [
    parentId,
    now,
  ]);
  await client.query(
    `UPDATE kidbot.child_profile c SET state='suspended' WHERE parent_id=$1 AND state='active'
    AND NOT EXISTS(SELECT 1 FROM kidbot.effective_child_consent(c.parent_id,c.id,'core_play',$2))`,
    [parentId, now],
  );
  await client.query("UPDATE kidbot.recovery_attempt SET state='completed' WHERE id=$1", [attempt.id]);
  return true;
}
export const contactIndex = (d: ParentIdentityDependencies, email: string): Buffer =>
  blindIndex(d.identityKeys, 'verified-contact', normalizedContact(email));
export async function enqueueParentMail(
  client: PoolClient,
  d: ParentIdentityDependencies,
  parentId: string,
  message: ParentMail,
  until: number,
): Promise<void> {
  const sealed = await sealIdentity(d.identityKeys, 'adult-notice', message);
  await client.query(
    'INSERT INTO kidbot.parent_mail(parent_id,sealed_message,expires_at_ms) VALUES($1,$2,$3)',
    [parentId, sealed, until],
  );
}
export async function enqueueConsentNotice(
  client: PoolClient,
  d: ParentIdentityDependencies,
  parentId: string,
  notice: { noticeId: string; noticeText: string },
  until: number,
): Promise<void> {
  const {
    rows: [p],
  } = await client.query(
    `SELECT notice_contact_ciphertext FROM kidbot.parent_account
    WHERE id=$1 AND state='active' AND contact_verified_at_ms IS NOT NULL`,
    [parentId],
  );
  if (!p) throw new Error('Notice destination unavailable');
  const to = await openIdentity<string>(
    d.identityKeys,
    'verified-contact',
    p.notice_contact_ciphertext.toString('utf8'),
  );
  await enqueueParentMail(client, d, parentId, { to, kind: 'consent_notice', ...notice }, until);
}
/** A lost delivery response retries with the same idempotency key. Expired codes are discarded. */
export async function deliverNextParentMail(d: ParentIdentityDependencies): Promise<boolean> {
  await requireServingPermission(d.attestStoreReady);
  const now = d.now();
  await Promise.all([
    d.pool.query('DELETE FROM kidbot.parent_login WHERE expires_at_ms <= $1', [now]),
    d.pool.query('DELETE FROM kidbot.action_proof WHERE expires_at_ms <= $1', [now]),
    d.pool.query('DELETE FROM kidbot.parent_contact_change WHERE expires_at_ms <= $1', [now]),
    d.pool.query('DELETE FROM kidbot.parent_factor_operation WHERE expires_at_ms <= $1', [now]),
    d.pool.query('DELETE FROM kidbot.parent_auth_budget WHERE window_start_ms < $1', [now - 86400000]),
  ]);
  await d.pool.query('DELETE FROM kidbot.parent_mail WHERE expires_at_ms <= $1', [now]);
  const lease = randomUUID();
  const {
    rows: [job],
  } = await d.pool.query(
    `UPDATE kidbot.parent_mail m SET lease=$2,lease_until_ms=$1::bigint+60000
    WHERE m.id=(SELECT q.id FROM kidbot.parent_mail q JOIN kidbot.parent_account p ON p.id=q.parent_id
      WHERE p.state NOT IN ('deleting','deleted') AND q.expires_at_ms>$1
      AND (q.lease_until_ms IS NULL OR q.lease_until_ms <= $1) ORDER BY q.expires_at_ms,q.id FOR UPDATE OF q SKIP LOCKED LIMIT 1)
    RETURNING m.id,m.parent_id`,
    [now, lease],
  );
  if (!job) return false;
  return withControlTransaction(d.pool, async (client) => {
    // Serialize dispatch with deletion acceptance, in the same account-first lock order as erasure.
    const {
      rows: [parent],
    } = await client.query('SELECT state FROM kidbot.parent_account WHERE id=$1 FOR SHARE', [job.parent_id]);
    if (!parent || ['deleting', 'deleted'].includes(parent.state)) return false;
    const {
      rows: [row],
    } = await client.query(
      `SELECT sealed_message,expires_at_ms,lease_until_ms FROM kidbot.parent_mail
      WHERE id=$1 AND parent_id=$2 AND lease=$3 FOR UPDATE`,
      [job.id, job.parent_id, lease],
    );
    if (!row) return false;
    const message = await openIdentity<ParentMail>(d.identityKeys, 'adult-notice', row.sealed_message);
    await requireServingPermission(d.attestStoreReady);
    const timeLeft = Math.min(Number(row.expires_at_ms), Number(row.lease_until_ms)) - d.now();
    if (timeLeft <= 0) return false;
    await d.mail.deliver(job.id, message, AbortSignal.timeout(Math.min(10000, timeLeft)));
    await client.query('DELETE FROM kidbot.parent_mail WHERE id=$1 AND lease=$2', [job.id, lease]);
    return true;
  });
}
export async function authBudget(
  client: PoolClient,
  d: ParentIdentityDependencies,
  scope: string,
  input: string,
  limit: number,
  windowMs: number,
): Promise<boolean> {
  const now = d.now();
  const start = now - (now % windowMs);
  await client.query('DELETE FROM kidbot.parent_auth_budget WHERE window_start_ms < $1', [now - 86400000]);
  const { rowCount } = await client.query(
    `INSERT INTO kidbot.parent_auth_budget(bucket,window_start_ms,count)
    VALUES($1,$2,1) ON CONFLICT(bucket) DO UPDATE SET
      count=CASE WHEN kidbot.parent_auth_budget.window_start_ms < excluded.window_start_ms
        THEN 1 ELSE kidbot.parent_auth_budget.count+1 END, window_start_ms=excluded.window_start_ms
    WHERE kidbot.parent_auth_budget.window_start_ms < excluded.window_start_ms OR kidbot.parent_auth_budget.count < $3`,
    [blindIndex(d.identityKeys, 'budget:' + scope, input), start, limit],
  );
  return rowCount === 1;
}
