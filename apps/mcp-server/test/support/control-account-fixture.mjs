// Synthetic persistence fixtures. No contact is deliverable and no identity/verifier is contacted.
import { createHash, randomUUID } from 'node:crypto';

const digest = (value) => createHash('sha256').update(value).digest();
const noticeId = '10000000-0000-4000-a000-000000000001';

export async function createConsentAttempt(pool, { parentId, parentSessionId, nowMs, purposes = ['core_play'] }) {
  const attemptId = randomUUID();
  const correlation = randomUUID();
  await pool.query(`
    INSERT INTO kidbot.consent_attempt
      (id,parent_id,parent_session_id,notice_id,purposes,verifier_issuer,correlation,method_version,
       account_epoch,consent_generation,notice_delivered_at_ms,accepted_at_ms,expires_at_ms)
    SELECT $1,id,$3,$4,$5,'synthetic-verifier',$6,'fixture-v1',security_epoch,
           consent_generation,$7::bigint,$7::bigint,$7::bigint+60000
    FROM kidbot.parent_account WHERE id=$2`, [attemptId,parentId,parentSessionId,noticeId,purposes,correlation,nowMs]);
  return { attemptId, correlation, noticeId, parentId, eventId: randomUUID() };
}

export async function settleFixtureReceipt(pool, attempt, nowMs, changes = {}) {
  const input = { ...attempt, issuer: 'synthetic-verifier', result: 'verified', keyId: 'fixture-key',
    issuedAt: nowMs, validUntil: null, ...changes };
  const evidence = digest(JSON.stringify([input.issuer,input.eventId,input.parentId,input.attemptId,
    input.noticeId,input.correlation,input.result,input.keyId,input.issuedAt,input.validUntil]));
  const { rows } = await pool.query(`
    SELECT kidbot.settle_consent($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) AS id`,
  [input.attemptId,input.parentId,input.noticeId,input.issuer,input.correlation,input.eventId,
    input.result,input.keyId,evidence,input.issuedAt,input.validUntil,nowMs]);
  return rows[0].id;
}

export async function createControlParent(pool, { nowMs = 100000 } = {}) {
  // Each DB is owned by its test. All synthetic families share a published notice.
  await pool.query(`INSERT INTO kidbot.notice_version
    (id,content_digest,policy_version,recipient_version,jurisdiction,method_version,published_at_ms)
    VALUES($1,$2,'fixture-policy-v1','fixture-recipients-v1','fixture-only','fixture-v1',0)
    ON CONFLICT DO NOTHING`, [noticeId, digest('synthetic notice')]);
  await pool.query(`INSERT INTO kidbot.current_notice(jurisdiction,notice_id)
    VALUES('fixture-only',$1) ON CONFLICT DO NOTHING`, [noticeId]);
  const parentId = randomUUID();
  const parentSessionId = randomUUID();
  await pool.query(`INSERT INTO kidbot.parent_account
    (id,state,notice_contact_ciphertext,contact_verified_at_ms,jurisdiction,created_at_ms)
    VALUES($1,'active',$2,$3,'fixture-only',$3)`, [parentId, Buffer.from([0x42]), nowMs]);
  await pool.query(`INSERT INTO kidbot.parent_identity (issuer,subject,parent_id,linked_at_ms)
    VALUES('synthetic-idp',$1,$2,$3)`, [randomUUID(),parentId,nowMs]);
  await pool.query(`INSERT INTO kidbot.parent_session
    (id,parent_id,token_hash,security_epoch,authenticated_at_ms,idle_expires_at_ms,expires_at_ms)
    VALUES($1,$2,$3,1,$4::bigint,$4::bigint+1800000,$4::bigint+43200000)`,
  [parentSessionId,parentId,digest(randomUUID()),nowMs]);
  return { parentId, parentSessionId, noticeId };
}

export async function createControlFamily(pool, { nowMs = 100000, ageBand = '7-9', purposes = ['core_play'] } = {}) {
  const parent = await createControlParent(pool, { nowMs });
  const attempt = await createConsentAttempt(pool, { ...parent, nowMs, purposes });
  const receiptId = await settleFixtureReceipt(pool, attempt, nowMs);
  const { rows } = await pool.query('SELECT kidbot.create_child($1,$2,$3,$4,$5,$6) AS id',
    [parent.parentId,receiptId,ageBand,'blue_fox',purposes,nowMs]);
  return { ...parent, childId: rows[0].id, receiptId };
}
