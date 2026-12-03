import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { withControlDatabase } from './support/control-database.mjs';
import { createControlFamily } from './support/control-account-fixture.mjs';
import {
  createControlDevice, prepareDeviceApproval, confirmPreparedDevice,
} from './support/control-device-fixture.mjs';

test('lost confirmation response can redeliver only the original live credentials for 30 seconds', async()=>{
  await withControlDatabase(async({first,second})=>{
    const family=await createControlFamily(first);
    const prepared=await prepareDeviceApproval(first,family);
    const key=randomUUID();
    const issued=await confirmPreparedDevice(first,prepared,prepared.nowMs,key);
    // The first DB transaction committed. Drop its response, then contact another instance.
    const restored=await confirmPreparedDevice(second,prepared,prepared.nowMs+29999,key);
    assert.ok(restored,'an identical request should recover the first issuance after response loss');
    assert.ok(issued.device===restored.device && issued.session===restored.session,'retry must deliver identical handles');
    assert.equal(issued.grantId,restored.grantId);
    const {rows:[receipt]}=await first.query('SELECT envelope FROM kidbot.device_delivery WHERE grant_id=$1',[issued.grantId]);
    assert.equal(receipt.envelope.split('.').length,5);
    assert.ok(!receipt.envelope.includes(issued.device) && !receipt.envelope.includes(issued.session));
    assert.equal(await confirmPreparedDevice(second,prepared,prepared.nowMs+29999,randomUUID()),null);
    assert.equal(await confirmPreparedDevice(second,{...prepared,confirmationDigest:randomBytes(32)},prepared.nowMs+29999,key),null);
    assert.equal(await confirmPreparedDevice(second,prepared,prepared.nowMs+30000,key),null);
    const counts=await first.query('SELECT (SELECT count(*) FROM kidbot.device_grant)::int AS grants,(SELECT count(*) FROM kidbot.play_session)::int AS sessions');
    assert.deepEqual(counts.rows[0],{grants:1,sessions:1});
    await first.query('SELECT kidbot.withdraw_child_purpose($1,$2,$3,1,$4)',[family.parentId,family.childId,'core_play',prepared.nowMs+1]);
    assert.equal(await confirmPreparedDevice(second,prepared,prepared.nowMs+2,key),null);
    await first.query('SELECT kidbot.purge_device_delivery($1)',[prepared.nowMs+30000]);
    assert.equal((await first.query('SELECT 1 FROM kidbot.device_delivery WHERE grant_id=$1',[issued.grantId])).rowCount,0);
  });
});

test('two instances consuming one physical confirmation create one grant and session', async () => {
  await withControlDatabase(async ({ first, second }) => {
    const family = await createControlFamily(first);
    const prepared = await prepareDeviceApproval(first, family);
    const held = await first.connect();
    try {
      await held.query('BEGIN');
      // Hold the common authority lock so both operations begin from the approved state.
      await held.query('SELECT id FROM kidbot.parent_account WHERE id=$1 FOR UPDATE', [family.parentId]);
      const a = confirmPreparedDevice(first, prepared);
      const b = confirmPreparedDevice(second, prepared);
      const resultsPromise = Promise.all([a, b]);
      // Observe both blocked callers before releasing the lock. Clear the
      // transaction-local activity snapshot each time so the barrier can advance.
      const deadline = performance.now() + 10000;
      for (;;) {
        await held.query('SELECT pg_stat_clear_snapshot()');
        const waits = await held.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database()
           AND wait_event_type='Lock' AND query LIKE 'SELECT id FROM kidbot.parent_account WHERE id=%FOR UPDATE'`,
        );
        if (waits.rows[0].n === 2) break;
        assert.ok(performance.now() < deadline, 'both service instances must reach the account lock');
      }
      await held.query('COMMIT');
      const results = await resultsPromise;
      assert.equal(results.filter(Boolean).length, 1);
      for (const table of ['device_grant', 'play_session']) {
        const count = await first.query('SELECT count(*)::int AS n FROM kidbot.' + table);
        assert.equal(count.rows[0].n, 1);
      }
      const activation = await first.query(
        'SELECT state, bootstrap_digest, code_digest, confirmation_digest FROM kidbot.activation WHERE id=$1',
        [prepared.activationId],
      );
      assert.deepEqual(activation.rows[0], {
        state: 'consumed', bootstrap_digest: null, code_digest: null, confirmation_digest: null,
      });
    } finally {
      await held.query('ROLLBACK');
      held.release();
    }
  });
});

test('shared setup needs a matching server-side handoff and logout row', async () => {
  await withControlDatabase(async ({ first }) => {
    const family = await createControlFamily(first);
    const setup = await prepareDeviceApproval(first, family, { sharedHandoff: true });
    assert.equal(await confirmPreparedDevice(first, setup), null);
    await first.query(
      `UPDATE kidbot.parent_session SET revoked_at_ms=$2 WHERE id=$1`, [family.parentSessionId, setup.nowMs],
    );
    assert.equal(await confirmPreparedDevice(first, setup), null);
    await first.query(
      `INSERT INTO kidbot.activation_handoff (activation_id,parent_id,parent_session_id,review_id,logged_out_at_ms)
       SELECT id,parent_id,parent_session_id,review_id,$2 FROM kidbot.activation WHERE id=$1`,
      [setup.activationId, setup.nowMs],
    );
    assert.ok(await confirmPreparedDevice(first, setup));
  });
});

test('a shared parent session cannot disable the required handoff when approving', async () => {
  await withControlDatabase(async ({ first }) => {
    const family = await createControlFamily(first);
    const { rows: [shared] } = await first.query(
      `INSERT INTO kidbot.parent_session
       (parent_id,token_hash,security_epoch,authenticated_at_ms,idle_expires_at_ms,expires_at_ms,shared_device)
       VALUES ($1,$2,1,100000,400000,500000,true) RETURNING id`, [family.parentId, randomBytes(32)],
    );
    const sharedFamily = { ...family, parentSessionId: shared.id };
    await assert.rejects(prepareDeviceApproval(first, sharedFamily), { code: '23514' });
    const approval = await prepareDeviceApproval(first, sharedFamily, { sharedHandoff: true });
    assert.equal(await confirmPreparedDevice(first, approval), null);
  });
});

test('background operations cannot extend inactivity or rewrite review evidence', async () => {
  await withControlDatabase(async ({ first }) => {
    const family = await createControlFamily(first);
    const device = await createControlDevice(first, family);
    await assert.rejects(first.query(
      `UPDATE kidbot.device_grant SET inactivity_expires_at_ms=inactivity_expires_at_ms+1000,version=version+1
       WHERE id=$1`, [device.grantId],
    ), { code: '23514' });
    await assert.rejects(first.query(
      'UPDATE kidbot.activation_review SET expires_at_ms=expires_at_ms+1000 WHERE activation_id=$1',
      [device.activationId],
    ), { code: '23514' });
  });
});

test('child cap serializes issuance and forbids silently evicting a different device', async () => {
  await withControlDatabase(async ({ first, second }) => {
    const family = await createControlFamily(first);
    await createControlDevice(first, family);
    await createControlDevice(first, family);
    const left = await prepareDeviceApproval(first, family);
    const right = await prepareDeviceApproval(second, family);
    const results = await Promise.all([confirmPreparedDevice(first, left), confirmPreparedDevice(second, right)]);
    assert.equal(results.filter(Boolean).length, 1);
    const active = await first.query("SELECT count(*)::int AS n FROM kidbot.device_grant WHERE state='active'");
    assert.equal(active.rows[0].n, 3);
  });
});

test('wrong device, wrong confirmation, exact expiry and changed parent epoch cannot mint credentials', async () => {
  await withControlDatabase(async ({ first }) => {
    const family = await createControlFamily(first);
    const setup = await prepareDeviceApproval(first, family);
    assert.equal(await confirmPreparedDevice(first, { ...setup, bootstrapDigest: randomBytes(32) }), null);
    assert.equal(await confirmPreparedDevice(first, { ...setup, confirmationDigest: randomBytes(32) }), null);
    assert.equal(await confirmPreparedDevice(first, setup, setup.expiresAtMs), null);
    await first.query('UPDATE kidbot.parent_account SET security_epoch=security_epoch+1, version=version+1 WHERE id=$1',
      [family.parentId]);
    assert.equal(await confirmPreparedDevice(first, setup), null);
    assert.equal((await first.query('SELECT count(*)::int AS n FROM kidbot.device_grant')).rows[0].n, 0);
  });
});

test('issued credentials have immutable grant, activation and exact profile ownership', async () => {
  await withControlDatabase(async ({ first }) => {
    const family = await createControlFamily(first);
    const other = await createControlFamily(first, { ageBand: '10-12' });
    const device = await createControlDevice(first, family);
    assert.ok(device.sessionId);
    await assert.rejects(first.query('UPDATE kidbot.device_grant SET parent_id=$1, child_id=$2 WHERE id=$3',
      [other.parentId, other.childId, device.grantId]), { code: '23514' });
    await assert.rejects(first.query('UPDATE kidbot.play_session SET grant_id=$1 WHERE id=$2',
      [randomUUID(), device.sessionId]), { code: '23514' });
    await assert.rejects(first.query("UPDATE kidbot.activation SET state='pending' WHERE id=$1",
      [device.activationId]), { code: '23514' });
  });
});
