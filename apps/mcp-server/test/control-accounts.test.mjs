import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { withControlDatabase } from './support/control-database.mjs';
import { createConsentAttempt, createControlParent, createControlFamily, settleFixtureReceipt } from './support/control-account-fixture.mjs';

const now = 100000;
const dbDenied = (error) => ['P0001','23505','23503','23514','23502','23P01'].includes(error.code);
const effective = (pool, parent, child, purpose = 'core_play', at = now) =>
  pool.query('SELECT * FROM kidbot.effective_child_consent($1,$2,$3,$4)', [parent,child,purpose,at]);

test('identity, receipt and child ownership remain bound across two connections', async () => {
  await withControlDatabase(async ({ first, second }) => {
    const family = await createControlFamily(first);
    const other = await createControlParent(second);
    const { rows } = await effective(second,family.parentId,family.childId);
    assert.equal(rows[0].receipt_id,family.receiptId);
    assert.equal(rows[0].notice_id,family.noticeId);
    assert.equal(rows[0].policy_version,'fixture-policy-v1');
    assert.equal((await effective(second,other.parentId,family.childId)).rowCount,0);
    assert.equal((await effective(second,family.parentId,family.childId,'microphone_input')).rowCount,0);
    await assert.rejects(second.query('UPDATE kidbot.child_profile SET parent_id=$1 WHERE id=$2',
      [other.parentId,family.childId]),dbDenied);
    await assert.rejects(second.query(`INSERT INTO kidbot.parent_identity(issuer,subject,parent_id,linked_at_ms)
      SELECT issuer,subject,$1,$3 FROM kidbot.parent_identity WHERE parent_id=$2`,
    [other.parentId,family.parentId,now]),dbDenied);
    await assert.rejects(second.query('UPDATE kidbot.parent_identity SET parent_id=$1 WHERE parent_id=$2',
      [other.parentId,family.parentId]),dbDenied);
    await assert.rejects(second.query('SELECT kidbot.create_child($1,$2,$3,$4,$5,$6)',
      [other.parentId,family.receiptId,'4-6','blue_fox',['core_play'],now]),dbDenied);
    await assert.rejects(second.query('SELECT kidbot.create_child($1,$2,$3,$4,$5,$6)',
      [family.parentId,family.receiptId,'4-6','blue_fox',['core_play','microphone_input'],now]),dbDenied);
    await assert.rejects(second.query(`INSERT INTO kidbot.child_profile(parent_id,age_band,preset,created_at_ms)
      VALUES($1,'4-6','blue_fox',$2)`,[other.parentId,now]),dbDenied);
    assert.equal((await second.query('SELECT id FROM kidbot.child_profile')).rowCount,1);
  });
});

test('verifier receipt ingestion is single-use and bound to attempt, policy, parent, time and evidence', async () => {
  await withControlDatabase(async ({ first, second }) => {
    const parent = await createControlParent(first);
    const attempt = await createConsentAttempt(first,{ ...parent, nowMs: now });
    for (const changes of [{parentId:randomUUID()},{noticeId:randomUUID()},{issuer:'other'},
      {correlation:randomUUID()},{issuedAt:now-1},{issuedAt:now+300001},{validUntil:now}]) {
      await assert.rejects(settleFixtureReceipt(second,attempt,now,changes),dbDenied);
    }
    await assert.rejects(settleFixtureReceipt(second,attempt,now+60000),dbDenied);
    const results = await Promise.all([settleFixtureReceipt(first,attempt,now),settleFixtureReceipt(second,attempt,now)]);
    assert.equal(results[0],results[1]);
    await assert.rejects(settleFixtureReceipt(second,attempt,now,{result:'rejected'}),dbDenied);
    await assert.rejects(settleFixtureReceipt(second,attempt,now,{eventId:randomUUID()}),dbDenied);
    await assert.rejects(second.query(`UPDATE kidbot.verification_receipt SET result='rejected' WHERE id=$1`,
      [results[0]]),dbDenied);
    assert.equal((await first.query('SELECT id FROM kidbot.verification_receipt')).rowCount,1);
  });
});

test('purpose withdrawal uses compare-and-swap and leaves core play intact', async () => {
  await withControlDatabase(async ({ first, second }) => {
    const f = await createControlFamily(first,{purposes:['core_play','metadata_history']});
    const revoke = (db) => db.query('SELECT kidbot.withdraw_child_purpose($1,$2,$3,$4,$5)',
      [f.parentId,f.childId,'metadata_history',1,now+1]);
    const outcomes = await Promise.allSettled([revoke(first),revoke(second)]);
    assert.equal(outcomes.filter((o)=>o.status==='fulfilled').length,1);
    assert.ok(dbDenied(outcomes.find((o)=>o.status==='rejected').reason));
    assert.equal((await effective(second,f.parentId,f.childId,'metadata_history',now+1)).rowCount,0);
    assert.equal((await effective(first,f.parentId,f.childId,'core_play',now+1)).rowCount,1);
    await assert.rejects(second.query(`UPDATE kidbot.consent_binding SET ended_at_ms=NULL
      WHERE parent_id=$1 AND purpose='metadata_history'`,[f.parentId]),dbDenied);
  });
});

test('policy replacement, expiry, recovery and deletion fence consent without issuing new authority', async () => {
  await withControlDatabase(async ({first,second}) => {
    const parent = await createControlParent(first);
    const attempt = await createConsentAttempt(first,{ ...parent,nowMs:now });
    const receipt = await settleFixtureReceipt(first,attempt,now,{validUntil:now+100});
    const {rows:[{id:child}]}=await first.query('SELECT kidbot.create_child($1,$2,$3,$4,$5,$6) AS id',
      [parent.parentId,receipt,'10-12','gold_owl',['core_play'],now]);
    assert.equal((await effective(second,parent.parentId,child,'core_play',now+99)).rowCount,1);
    assert.equal((await effective(second,parent.parentId,child,'core_play',now+100)).rowCount,0);
    const fresh = await createConsentAttempt(first,{ ...parent, nowMs:now+1 });
    await second.query('SELECT kidbot.restrict_parent($1,$2,$3)',[parent.parentId,1,'recovery_restricted']);
    await assert.rejects(settleFixtureReceipt(first,fresh,now+2),dbDenied);
    assert.equal((await effective(second,parent.parentId,child,'core_play',now+2)).rowCount,0);
    await second.query('SELECT kidbot.restrict_parent($1,$2,$3)',[parent.parentId,2,'deleting']);
    await assert.rejects(settleFixtureReceipt(first,fresh,now+3),dbDenied);
    await assert.rejects(second.query("UPDATE kidbot.parent_account SET state='active' WHERE id=$1",[parent.parentId]),dbDenied);
    const f = await createControlFamily(first);
    await first.query(`INSERT INTO kidbot.notice_version(id,content_digest,policy_version,recipient_version,jurisdiction,method_version,published_at_ms)
      SELECT $1,content_digest,'v2','v2',jurisdiction,method_version,$2 FROM kidbot.notice_version WHERE id=$3`,
      [fresh.attemptId,now+2,f.noticeId]);
    await second.query("UPDATE kidbot.current_notice SET notice_id=$1 WHERE jurisdiction='fixture-only'",[fresh.attemptId]);
    assert.equal((await effective(second,f.parentId,f.childId,'core_play',now+3)).rowCount,0);
  });
});

test('action proofs cannot change binding, be consumed twice, or cross a session deadline', async () => {
  await withControlDatabase(async ({first,second}) => {
    const {parentId,parentSessionId}=await createControlParent(first);
    const other=await createControlParent(second);
    const action='device.approve';
    const body=Buffer.alloc(32,0xAA);
    const proof=async ()=>(await first.query(`INSERT INTO kidbot.action_proof
      (parent_id,parent_session_id,action,payload_digest,verified_at_ms,expires_at_ms)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,[parentId,parentSessionId,action,body,now,now+120000])).rows[0].id;
    const id=await proof();
    const consume=(pool, args)=>pool.query('SELECT kidbot.consume_action_proof($1,$2,$3,$4,$5,$6)',args);
    for(const args of [[other.parentId,other.parentSessionId,id,action,body,now],
      [parentId,parentSessionId,id,'device.revoke',body,now],
      [parentId,parentSessionId,id,action,Buffer.alloc(32,0xBB),now],
      [parentId,parentSessionId,id,action,body,now+120000]]) {
      await assert.rejects(consume(second,args),dbDenied);
    }
    await consume(first,[parentId,parentSessionId,id,action,body,now]);
    await assert.rejects(consume(second,[parentId,parentSessionId,id,action,body,now]),dbDenied);
    await assert.rejects(second.query('UPDATE kidbot.action_proof SET consumed_at_ms=NULL WHERE id=$1',[id]),dbDenied);
    const next=await proof();
    await first.query('UPDATE kidbot.parent_session SET revoked_at_ms=$1 WHERE id=$2',[now,parentSessionId]);
    await assert.rejects(consume(second,[parentId,parentSessionId,next,action,body,now]),dbDenied);
  });
});

test('core re-consent requires new receipt and advances the profile fence before reactivation', async () => {
  await withControlDatabase(async ({first,second}) => {
    const f=await createControlFamily(first,{purposes:['core_play','metadata_history']});
    const enable=(receipt)=>second.query('SELECT kidbot.bind_child_purpose($1,$2,$3,$4,$5,$6)',
      [f.parentId,f.childId,'core_play',receipt,2,now+2]);
    await first.query('SELECT kidbot.withdraw_child_purpose($1,$2,$3,1,$4)',[f.parentId,f.childId,'core_play',now+1]);
    assert.equal((await effective(second,f.parentId,f.childId,'metadata_history',now+1)).rowCount,0);
    await assert.rejects(enable(f.receiptId),dbDenied);
    const attempt=await createConsentAttempt(second,{...f,nowMs:now+2});
    const freshReceipt=await settleFixtureReceipt(first,attempt,now+2);
    await enable(freshReceipt);
    const {rows:[core]}=await effective(second,f.parentId,f.childId,'core_play',now+2);
    assert.equal(core.receipt_id,freshReceipt);
    assert.equal(Number(core.security_epoch),2);
    assert.equal((await effective(second,f.parentId,f.childId,'metadata_history',now+2)).rowCount,0);
    const {rows:[profile]}=await first.query('SELECT security_epoch FROM kidbot.child_profile WHERE id=$1',[f.childId]);
    assert.ok(Number(profile.security_epoch)>1);
  });
});

test('recovery challenges stay with their original parent and terminal attempts cannot reopen',async()=>{
  await withControlDatabase(async({first,second})=>{
    const a=await createControlParent(first);
    const b=await createControlParent(second);
    const {rows:[attempt]}=await first.query(`INSERT INTO kidbot.recovery_attempt
      (parent_id,principal_hash,contact_challenge_hash,security_epoch,created_at_ms,contact_expires_at_ms,expires_at_ms)
      VALUES($1,$2,$3,1,$4,$5,$6) RETURNING id`,[a.parentId,Buffer.alloc(32,1),Buffer.alloc(32,2),now,now+1000,now+2000]);
    await assert.rejects(second.query('UPDATE kidbot.recovery_attempt SET parent_id=$1 WHERE id=$2',
      [b.parentId,attempt.id]),dbDenied);
    await first.query("UPDATE kidbot.recovery_attempt SET state='expired' WHERE id=$1",[attempt.id]);
    await assert.rejects(second.query("UPDATE kidbot.recovery_attempt SET state='pending' WHERE id=$1",[attempt.id]),dbDenied);
  });
});
