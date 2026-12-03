import type { Pool } from 'pg';
import { withControlTransaction } from './controlStore.js';

type CredentialDigest = Buffer;

export interface DeviceLifetimePolicy {
  readonly grantMs: number;
  readonly inactivityMs: number;
  readonly sessionMs: number;
  readonly grantsPerChild: number;
  readonly grantsPerParent: number;
}

export const deviceLifetimeDefaults: DeviceLifetimePolicy = Object.freeze({
  grantMs: 30 * 24 * 60 * 60_000,
  inactivityMs: 7 * 24 * 60 * 60_000,
  sessionMs: 10 * 60_000,
  grantsPerChild: 3,
  grantsPerParent: 10,
});

/** Internal control-store inputs. Authentication and credential generation are
 * server responsibilities. A client must never choose issued credentials or deadlines.
 */
interface DeviceConfirmation {
  readonly bootstrapDigest: CredentialDigest;
  readonly confirmationDigest: CredentialDigest;
  readonly expectedVersion: number;
  readonly newDeviceDigest: CredentialDigest;
  readonly newSessionDigest: CredentialDigest;
}

interface IssuedDevice {
  readonly activationId: string;
  readonly deviceId: string;
  readonly grantId: string;
  readonly sessionId: string;
}

function validateInputs(input: DeviceConfirmation, policy: DeviceLifetimePolicy) {
  const digests = [input.bootstrapDigest, input.confirmationDigest, input.newDeviceDigest, input.newSessionDigest];
  if (!Number.isSafeInteger(input.expectedVersion) ||
      input.expectedVersion < 1 || !digests.every(value => Buffer.isBuffer(value) && value.length === 32) ||
      new Set(digests.map(value => value.toString('hex'))).size !== digests.length) {
    throw new Error('Invalid device confirmation input');
  }
  const limits = [policy.grantMs, policy.inactivityMs, policy.sessionMs, policy.grantsPerChild, policy.grantsPerParent];
  if (!limits.every(value => Number.isSafeInteger(value) && value > 0) ||
      policy.inactivityMs > policy.grantMs ||
      policy.sessionMs > policy.inactivityMs || policy.grantsPerChild > policy.grantsPerParent) {
    throw new Error('Invalid device lifetime policy');
  }
}

/** Atomically redeem a physical-device confirmation after a separate approval.
 * No account or profile selector comes from the confirmation request.
 */
export async function consumeApprovedDevice(
  pool: Pool,
  input: DeviceConfirmation,
  clock: () => number = Date.now,
  policy: DeviceLifetimePolicy = deviceLifetimeDefaults,
): Promise<IssuedDevice | null> {
  validateInputs(input, policy);
  return withControlTransaction(pool, async client => {
    // This initial lookup is only a lock-order hint. The conditional update
    // below rechecks all authority after locking the account and child.
    const { rows: [subject] } = await client.query<{ id: string; parent_id: string; child_id: string }>(
      `SELECT id,parent_id,child_id FROM kidbot.activation
       WHERE state='awaiting_confirmation' AND bootstrap_digest=$1 AND confirmation_digest=$2`,
      [input.bootstrapDigest, input.confirmationDigest],
    );
    if (!subject) return null;
    await client.query('SELECT id FROM kidbot.parent_account WHERE id=$1 FOR UPDATE', [subject.parent_id]);
    await client.query('SELECT id FROM kidbot.child_profile WHERE parent_id=$1 AND id=$2 FOR UPDATE',
      [subject.parent_id, subject.child_id]);
    await client.query('SELECT id FROM kidbot.activation WHERE id=$1 FOR UPDATE', [subject.id]);
    // Lock contention can outlast a five-minute pairing. Check the time after
    // acquiring the locks that order consumption, cancellation and revocation.
    const nowMs = clock();
    if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isSafeInteger(nowMs + policy.grantMs)) {
      throw new Error('Invalid device clock');
    }

    const { rows: [usable] } = await client.query<{ parent_count: number; child_count: number }>(
      `SELECT count(*)::int AS parent_count, count(*) FILTER (WHERE child_id=$2)::int AS child_count
       FROM kidbot.device_grant WHERE parent_id=$1 AND state='active'
       AND expires_at_ms > $3 AND inactivity_expires_at_ms > $3`,
      [subject.parent_id, subject.child_id, nowMs],
    );
    if (!usable || usable.parent_count >= policy.grantsPerParent || usable.child_count >= policy.grantsPerChild) {
      return null;
    }

    const { rows: [activation] } = await client.query<{
      id: string; device_id: string; account_epoch: string; child_epoch: string; core_consent_epoch: string;
    }>(
      `UPDATE kidbot.activation a SET state='consumed', version=a.version+1,
         bootstrap_digest=NULL,code_digest=NULL,confirmation_digest=NULL
       FROM kidbot.parent_account p, kidbot.child_profile c,
         kidbot.effective_child_consent($1,$2,'core_play',$3) e
       WHERE a.id=$4 AND a.version=$5 AND a.state='awaiting_confirmation'
         AND a.bootstrap_digest=$6 AND a.confirmation_digest=$7
         AND a.approved_at_ms <= $3 AND a.expires_at_ms > $3
         AND p.id=$1 AND p.state='active' AND p.security_epoch=a.account_epoch
         AND a.parent_id=p.id AND c.parent_id=p.id AND a.child_id=c.id AND c.id=$2
         AND c.state='active' AND c.security_epoch=a.child_epoch
         AND e.receipt_id=a.receipt_id AND e.security_epoch=a.core_consent_epoch
         AND (NOT a.shared_handoff OR EXISTS (
           SELECT 1 FROM kidbot.activation_handoff h
           JOIN kidbot.parent_session s ON s.id=h.parent_session_id AND s.parent_id=h.parent_id
           WHERE h.activation_id=a.id AND h.review_id=a.review_id AND h.parent_id=a.parent_id
             AND h.parent_session_id=a.parent_session_id AND s.revoked_at_ms=h.logged_out_at_ms
             AND h.logged_out_at_ms >= a.approved_at_ms AND h.logged_out_at_ms <= $3))
       RETURNING a.id,a.device_id,a.account_epoch,a.child_epoch,a.core_consent_epoch`,
      [subject.parent_id, subject.child_id, nowMs, subject.id, input.expectedVersion,
        input.bootstrapDigest, input.confirmationDigest],
    );
    if (!activation) return null;
    const { rows: [grant] } = await client.query<{ id: string }>(
      `INSERT INTO kidbot.device_grant (
         parent_id,child_id,activation_id,device_id,account_epoch,child_epoch,core_consent_epoch,
         credential_digest,issued_at_ms,last_foreground_at_ms,expires_at_ms,inactivity_expires_at_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11) RETURNING id`,
      [subject.parent_id, subject.child_id, activation.id, activation.device_id,
        activation.account_epoch, activation.child_epoch, activation.core_consent_epoch, input.newDeviceDigest,
        nowMs, nowMs + policy.grantMs, nowMs + policy.inactivityMs],
    );
    if (!grant) throw new Error('Device issuance failed');
    const { rows: [session] } = await client.query<{ id: string }>(
      `INSERT INTO kidbot.play_session (parent_id,child_id,grant_id,account_epoch,child_epoch,
         core_consent_epoch,grant_epoch,credential_digest,issued_at_ms,expires_at_ms)
       SELECT parent_id,child_id,id,account_epoch,child_epoch,core_consent_epoch,security_epoch,$2,$3,$4
       FROM kidbot.device_grant WHERE id=$1 RETURNING id`,
      [grant.id, input.newSessionDigest, nowMs, nowMs + policy.sessionMs],
    );
    if (!session) throw new Error('Play session issuance failed');
    return { activationId: activation.id, deviceId: activation.device_id, grantId: grant.id, sessionId: session.id };
  });
}
