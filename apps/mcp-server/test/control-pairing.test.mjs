import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { withControlDatabase } from './support/control-database.mjs';
import { createControlFamily } from './support/control-account-fixture.mjs';
import { createControlDevice } from './support/control-device-fixture.mjs';
import { createDevicePairing } from '../src/auth/deviceRoutesStore.ts';
import { actionDigest, digestHandle } from '../src/auth/parentIdentity.ts';

function stores(first, second, getTime) {
  const keys = { digest: randomBytes(32), envelope: randomBytes(32) };
  const options = { keys, now: getTime, canBootstrap: async () => true, allowRenewal: async () => true };
  return [first, second].map((pool) => createDevicePairing({ ...options, pool }));
}

test('stale account epochs neither consume usable device slots nor appear active to the parent', async () => {
  await withControlDatabase(async ({ first, second }) => {
    const family = await createControlFamily(first);
    for (let index = 0; index < 3; index++) await createControlDevice(first, family);
    const time = 100100;
    await first.query(
      'UPDATE kidbot.parent_account SET security_epoch=security_epoch+1,version=version+1 WHERE id=$1',
      [family.parentId],
    );
    const {
      rows: [newSession],
    } = await first.query(
      `INSERT INTO kidbot.parent_session(parent_id,token_hash,security_epoch,
      authenticated_at_ms,idle_expires_at_ms,expires_at_ms) VALUES ($1,$2,2,$3,400000,500000) RETURNING id`,
      [family.parentId, randomBytes(32), time],
    );
    const replacement = await createControlDevice(
      second,
      { ...family, parentSessionId: newSession.id },
      { nowMs: time },
    );
    const listed = await first.query('SELECT id,effective_state FROM kidbot.device_states($1,$2)', [
      family.parentId,
      time,
    ]);
    assert.deepEqual(
      listed.rows.filter((x) => x.effective_state === 'active').map((x) => x.id),
      [replacement.grantId],
    );
    assert.equal(listed.rows.filter((x) => x.effective_state === 'revoked').length, 3);
  });
});

test('bootstrap challenge is single-use, polling is paced, and exact expiry denies activation', async () => {
  await withControlDatabase(async ({ first, second }) => {
    let now = 100000;
    const [a, b] = stores(first, second, () => now);
    const client = await a.startChallenge(null, '127.0.0.1');
    const start = await b.start(client.bootstrap, client.challenge, 'tablet');
    assert.match(start.code, /^[BCDFGHJKLMNPQRSTVWXZ]{5}-[BCDFGHJKLMNPQRSTVWXZ]{5}$/);
    assert.equal(start.expiresAtMs, now + 300000);
    await assert.rejects(a.start(client.bootstrap, client.challenge, 'tablet'));
    const state = await a.status(client.bootstrap);
    assert.equal(state.state, 'pending');
    await assert.rejects(b.status(client.bootstrap), { code: 'slow_down' });
    now = start.expiresAtMs;
    await assert.rejects(a.status(client.bootstrap), { code: 'activation_expired' });
    assert.equal((await first.query('SELECT count(*)::int AS n FROM kidbot.device_grant')).rows[0].n, 0);
  });
});

test('device pairing and grant renewal preserve one authority through retries and revoke a reused family', async () => {
  await withControlDatabase(async ({ first, second }) => {
    let now = 100000;
    const [a, b] = stores(first, second, () => now);
    const parent = await createControlFamily(first);
    const parentHandle = randomBytes(32).toString('base64url');
    const parentSessionId = randomUUID();
    await first.query(
      `INSERT INTO kidbot.parent_session
      (id,parent_id,token_hash,security_epoch,authenticated_at_ms,idle_expires_at_ms,expires_at_ms)
      VALUES($1,$2,$3,1,$4,400000,500000)`,
      [parentSessionId, parent.parentId, digestHandle(parentHandle), now],
    );
    const bootstrap = await a.startChallenge(null, '127.0.0.1');
    const setup = await a.start(bootstrap.bootstrap, bootstrap.challenge, 'tablet');
    const client = await first.connect();
    let review;
    try {
      await client.query('BEGIN');
      review = await a.review(
        client,
        { parentId: parent.parentId, sessionId: parentSessionId },
        setup.code,
        '127.0.0.1',
      );
      await client.query('COMMIT');
      const proofId = randomUUID();
      await client.query(
        `INSERT INTO kidbot.action_proof
        (id,parent_id,parent_session_id,action,payload_digest,verified_at_ms,expires_at_ms)
        VALUES($1,$2,$3,'device.activate',$4,$5,$6)`,
        [
          proofId,
          parent.parentId,
          parentSessionId,
          actionDigest('device.activate', [review.reviewId, review.version, parent.childId]),
          now,
          now + 120000,
        ],
      );
      const req = { headers: { cookie: `__Host-kb-parent=${parentHandle}; __Host-kb-action=${proofId}` } };
      await client.query('BEGIN');
      await a.approve(client, req, review.reviewId, review.version, parent.childId, randomUUID());
      await client.query('COMMIT');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    const awaiting = await b.status(bootstrap.bootstrap);
    assert.equal(awaiting.state, 'awaiting_confirmation');
    assert.equal(awaiting.phrase, review.phrase);
    const key = randomUUID();
    const grant = await a.confirm(bootstrap.bootstrap, awaiting.confirmation, awaiting.version, key);
    const retry = await b.confirm(bootstrap.bootstrap, awaiting.confirmation, awaiting.version, key);
    assert.ok(
      retry.device === grant.device && retry.session === grant.session,
      'replay returns the original credentials',
    );
    const resumed = await b.session(grant.device, grant.session);
    assert.equal(resumed.ageBand, '7-9');
    assert.equal(resumed.preset, 'blue_fox');
    assert.equal(Object.hasOwn(resumed, 'parentId'), false);
    const rotationKey = randomUUID();
    now += 100;
    const [rotated, duplicate] = await Promise.all([
      b.renew(grant.device, resumed.version, rotationKey),
      a.renew(grant.device, resumed.version, rotationKey),
    ]);
    assert.ok(
      rotated.device !== grant.device && rotated.session !== grant.session,
      'fresh credentials after rotation',
    );
    assert.ok(
      duplicate.device === rotated.device && duplicate.session === rotated.session,
      'same-key rotations converge',
    );
    await assert.rejects(a.renew(grant.device, resumed.version, randomUUID()), { code: 'access_revoked' });
    await assert.rejects(b.session(rotated.device, rotated.session), { code: 'access_revoked' });
    assert.equal((await first.query('SELECT count(*)::int AS n FROM kidbot.device_grant')).rows[0].n, 1);
  });
});
