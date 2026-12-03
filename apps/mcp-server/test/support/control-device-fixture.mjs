import { randomBytes, randomUUID } from 'node:crypto';
import { confirmApprovedDevice } from '../../src/auth/deviceConfirmation.ts';
const keys={digest:randomBytes(32),envelope:randomBytes(32)};

// Stand in only for the authenticated parent approval in store-level tests.
// The real final confirmation uses the durable transition and policy read.
export async function prepareDeviceApproval(pool, family, { nowMs = 100000, sharedHandoff = false } = {}) {
  const bootstrapDigest = randomBytes(32);
  const confirmationDigest = randomBytes(32);
  const expiresAtMs = nowMs + 300000;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [activation] } = await client.query(
      `INSERT INTO kidbot.activation (bootstrap_digest,code_digest,platform,phrase_color,phrase_animal,
         created_at_ms,expires_at_ms) VALUES ($1,$2,'tablet',0,1,$3,$4) RETURNING id`,
      [bootstrapDigest, randomBytes(32), nowMs, expiresAtMs],
    );
    const { rows: [review] } = await client.query(
      `INSERT INTO kidbot.activation_review (activation_id,activation_version,parent_id,parent_session_id,created_at_ms,expires_at_ms)
       VALUES ($1,1,$2,$3,$4,$5) RETURNING id`,
      [activation.id, family.parentId, family.parentSessionId, nowMs, expiresAtMs],
    );
    const result = await client.query(
      `UPDATE kidbot.activation a SET state='awaiting_confirmation', version=2, parent_id=p.id,child_id=c.id,
         approved_at_ms=$3,parent_session_id=$4,review_id=$5,shared_handoff=$6,account_epoch=p.security_epoch,
         child_epoch=c.security_epoch,core_consent_epoch=e.security_epoch,receipt_id=e.receipt_id,confirmation_digest=$7
       FROM kidbot.parent_account p,kidbot.child_profile c,kidbot.effective_child_consent($1,$2,'core_play',$3) e
       WHERE a.id=$8 AND p.id=$1 AND c.id=$2 AND c.parent_id=p.id`,
      [family.parentId, family.childId, nowMs, family.parentSessionId, review.id, sharedHandoff,
        confirmationDigest, activation.id],
    );
    if (result.rowCount !== 1) throw new Error('Synthetic approval requires effective core consent');
    await client.query('COMMIT');
    return { activationId: activation.id, bootstrapDigest, confirmationDigest, nowMs, expiresAtMs };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export function confirmPreparedDevice(pool,setup,nowMs=setup.nowMs,key=randomUUID(),authorizeDelivery=async()=>{}) {
  return confirmApprovedDevice({pool,keys,now:()=>nowMs,authorizeDelivery}, {
    bootstrapDigest:setup.bootstrapDigest,confirmationDigest:setup.confirmationDigest,expectedVersion:2,requestKey:key,
  });
}

export async function createControlDevice(pool, family, options) {
  const setup = await prepareDeviceApproval(pool, family, options);
  const device = await confirmPreparedDevice(pool, setup);
  if (!device) throw new Error('Synthetic device could not be issued');
  return device;
}
