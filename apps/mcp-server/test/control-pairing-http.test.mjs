import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import { withControlDatabase } from './support/control-database.mjs';
import { createControlFamily } from './support/control-account-fixture.mjs';
import { controlBoundary, controlErrorHandler } from '../src/auth/controlHttp.ts';
import { createDeviceRouter, createParentDeviceRouter } from '../src/auth/deviceRoutes.ts';
import { actionDigest, digestHandle } from '../src/auth/parentIdentity.ts';
import { createDevicePairing } from '../src/auth/deviceRoutesStore.ts';

async function serve(pool, keys, router, now, body, allowRenewal = async () => true) {
  const app = express();
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  app.use(
    '/api/v1',
    controlBoundary(origin),
    express.json({ limit: '4kb' }),
    router({ pool, now, keys, canBootstrap: async () => true, allowRenewal }),
  );
  app.use(controlErrorHandler);
  const post = (path, data, headers = {}) =>
    fetch(origin + '/api/v1' + path, {
      method: 'POST',
      headers: { origin, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(data),
    });
  try {
    return await body({ post, origin });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

test('two concurrent identical parent approvals return the same handoff status and bind only the owned child', async () => {
  await withControlDatabase(async ({ first, second }) => {
    const keys = { digest: randomBytes(32), envelope: randomBytes(32) };
    const now = () => 100000;
    const store = createDevicePairing({
      pool: first,
      keys,
      now,
      canBootstrap: async () => true,
      allowRenewal: async () => true,
    });
    const owner = await createControlFamily(first),
      other = await createControlFamily(second);
    const handle = randomBytes(32).toString('base64url'),
      parentSessionId = randomUUID();
    await first.query(
      `INSERT INTO kidbot.parent_session(id,parent_id,token_hash,security_epoch,authenticated_at_ms,idle_expires_at_ms,expires_at_ms)
      VALUES($1,$2,$3,1,100000,400000,500000)`,
      [parentSessionId, owner.parentId, digestHandle(handle)],
    );
    const bootstrap = await store.startChallenge(null, '127.0.0.1');
    const setup = await store.start(bootstrap.bootstrap, bootstrap.challenge, 'tablet');
    await serve(first, keys, createParentDeviceRouter, now, async (a) => {
      await serve(second, keys, createParentDeviceRouter, now, async (b) => {
        const identity = { cookie: '__Host-kb-parent=' + handle };
        const lookup = await a.post('/parent/activation-reviews', { code: setup.code }, identity);
        assert.equal(lookup.status, 201);
        const review = await lookup.json(),
          proof = randomUUID(),
          key = randomUUID();
        await first.query(
          `INSERT INTO kidbot.action_proof(id,parent_id,parent_session_id,action,payload_digest,verified_at_ms,expires_at_ms)
          VALUES($1,$2,$3,'device.activate',$4,100000,220000)`,
          [
            proof,
            owner.parentId,
            parentSessionId,
            actionDigest('device.activate', [review.reviewId, review.version, owner.childId]),
          ],
        );
        const headers = {
          cookie: identity.cookie + '; __Host-kb-action=' + proof,
          'Idempotency-Key': key,
        };
        const path = '/parent/activation-reviews/' + review.reviewId + '/approve';
        const body = { childId: owner.childId, expectedVersion: review.version };
        assert.equal(
          (await a.post(path, { ...body, childId: other.childId }, headers)).status,
          409,
        );
        const blocker = await first.connect();
        try {
          await blocker.query('BEGIN');
          await blocker.query('SELECT id FROM kidbot.parent_account WHERE id=$1 FOR UPDATE', [
            owner.parentId,
          ]);
          const attempts = Promise.all([a.post(path, body, headers), b.post(path, body, headers)]);
          const deadline = performance.now() + 10000;
          for (;;) {
            await blocker.query('SELECT pg_stat_clear_snapshot()');
            const {
              rows: [r],
            } = await blocker.query(`SELECT count(*)::int n FROM pg_stat_activity
              WHERE datname=current_database() AND wait_event_type='Lock'`);
            if (r.n >= 2) break;
            assert.ok(
              performance.now() < deadline,
              'both approval attempts reach the authority lock',
            );
          }
          await blocker.query('COMMIT');
          const responses = await attempts;
          assert.deepEqual(
            responses.map((r) => r.status),
            [202, 202],
          );
        } finally {
          await blocker.query('ROLLBACK');
          blocker.release();
        }
        const {
          rows: [approval],
        } = await first.query('SELECT parent_id,child_id,state FROM kidbot.activation');
        assert.deepEqual(approval, {
          parent_id: owner.parentId,
          child_id: owner.childId,
          state: 'awaiting_confirmation',
        });
        assert.equal(
          (await first.query('SELECT count(*)::int n FROM kidbot.activation_handoff')).rows[0].n,
          1,
        );
      });
    });
  });
});

test('approval and physical review both require live policy before exposing the child binding', async () => {
  await withControlDatabase(async ({ first, second }) => {
    const owner = await createControlFamily(first);
    const handle = randomBytes(32).toString('base64url');
    const sessionId = randomUUID();
    const keys = { digest: randomBytes(32), envelope: randomBytes(32) };
    let time = 100000;
    let eligible = false;
    let online = true;
    const now = () => time;
    const check = async (_client, parentId, childId) => {
      assert.equal(parentId, owner.parentId);
      assert.equal(childId, owner.childId);
      if (!online) throw new Error('Synthetic policy outage');
      return eligible;
    };
    await first.query(
      `INSERT INTO kidbot.parent_session(id,parent_id,token_hash,security_epoch,authenticated_at_ms,idle_expires_at_ms,expires_at_ms)
       VALUES($1,$2,$3,1,100000,400000,500000)`,
      [sessionId, owner.parentId, digestHandle(handle)],
    );
    const store = createDevicePairing({
      pool: first,
      keys,
      now,
      canBootstrap: async () => true,
      allowRenewal: check,
    });
    const challenge = await store.startChallenge(null, '127.0.0.1');
    const setup = await store.start(challenge.bootstrap, challenge.challenge, 'tablet');
    await serve(
      first,
      keys,
      createParentDeviceRouter,
      now,
      async (parent) => {
        const headers = { cookie: '__Host-kb-parent=' + handle, 'Idempotency-Key': randomUUID() };
        const lookup = await parent.post(
          '/parent/activation-reviews',
          { code: setup.code },
          headers,
        );
        assert.equal(lookup.status, 201);
        const review = await lookup.json();
        const proof = randomUUID();
        await first.query(
          `INSERT INTO kidbot.action_proof(id,parent_id,parent_session_id,action,payload_digest,verified_at_ms,expires_at_ms)
         VALUES($1,$2,$3,'device.activate',$4,100000,220000)`,
          [
            proof,
            owner.parentId,
            sessionId,
            actionDigest('device.activate', [review.reviewId, review.version, owner.childId]),
          ],
        );
        headers.cookie += '; __Host-kb-action=' + proof;
        const approve = () =>
          parent.post(
            '/parent/activation-reviews/' + review.reviewId + '/approve',
            { childId: owner.childId, expectedVersion: review.version },
            headers,
          );
        for (online of [false, true]) assert.equal((await approve()).status, 503);
        assert.deepEqual(
          (await first.query('SELECT state,parent_id,child_id FROM kidbot.activation')).rows,
          [{ state: 'pending', parent_id: null, child_id: null }],
        );
        assert.equal(
          (
            await first.query('SELECT revoked_at_ms FROM kidbot.parent_session WHERE id=$1', [
              sessionId,
            ])
          ).rows[0].revoked_at_ms,
          null,
        );
        assert.equal(
          (await first.query('SELECT activation_id FROM kidbot.activation_handoff')).rowCount,
          0,
        );
        eligible = true;
        assert.equal((await approve()).status, 202);
      },
      check,
    );
    await serve(
      second,
      keys,
      createDeviceRouter,
      now,
      async (play) => {
        const poll = () =>
          play.post(
            '/activation/status',
            {},
            { cookie: '__Host-kb-bootstrap=' + challenge.bootstrap },
          );
        eligible = false;
        for (online of [false, true]) {
          const response = await poll();
          assert.equal(response.status, 503);
          assert.equal(response.headers.get('set-cookie'), null);
          const body = await response.json();
          assert.deepEqual(Object.keys(body), ['error']);
          const limited = await poll();
          assert.equal(limited.status, 429);
          time += Number(limited.headers.get('retry-after')) * 1000;
        }
        eligible = true;
        const response = await poll();
        assert.equal(response.status, 200);
        assert.equal((await response.json()).preset, 'blue_fox');
        assert.equal((await second.query('SELECT id FROM kidbot.device_grant')).rowCount, 0);
      },
      check,
    );
  });
});

test('challenge cookies are HttpOnly, setup and lookup budgets cover multiple service instances', async () => {
  await withControlDatabase(async ({ first, second }) => {
    const keys = { digest: randomBytes(32), envelope: randomBytes(32) };
    const now = () => 100000;
    const family = await createControlFamily(first);
    const handle = randomBytes(32).toString('base64url');
    await first.query(
      `INSERT INTO kidbot.parent_session(parent_id,token_hash,security_epoch,authenticated_at_ms,idle_expires_at_ms,expires_at_ms)
      VALUES($1,$2,1,100000,400000,500000)`,
      [family.parentId, digestHandle(handle)],
    );
    await serve(first, keys, createDeviceRouter, now, async (play) => {
      const denied = await play.post(
        '/activation/start-challenge',
        {},
        { origin: 'https://foreign.invalid' },
      );
      assert.equal(denied.status, 403);
      const bootstrap = await play.post('/activation/start-challenge', {});
      assert.equal(bootstrap.status, 204);
      const cookies = bootstrap.headers.getSetCookie();
      assert.equal(cookies.length, 2);
      assert.ok(
        cookies.every(
          (c) => c.includes('HttpOnly') && c.includes('Secure') && c.includes('SameSite=Strict'),
        ),
      );
      const header = cookies.map((c) => c.split(';')[0]).join('; ');
      const extra = await play.post(
        '/activations',
        { platform: 'phone', childId: family.childId },
        { cookie: header },
      );
      assert.equal(extra.status, 400);
      const created = await play.post('/activations', { platform: 'phone' }, { cookie: header });
      assert.equal(created.status, 201);
      const info = await created.json();
      assert.deepEqual(Object.keys(info).sort(), ['code', 'expiresAtMs']);
      assert.equal(
        (await play.post('/activations', { platform: 'phone' }, { cookie: header })).status,
        409,
      );
      await serve(first, keys, createParentDeviceRouter, now, async (left) => {
        await serve(second, keys, createParentDeviceRouter, now, async (right) => {
          const identity = { cookie: '__Host-kb-parent=' + handle };
          const childOnly = await left.post(
            '/parent/activation-reviews',
            { code: info.code },
            { cookie: header },
          );
          assert.equal(childOnly.status, 401);
          for (let attempt = 0; attempt < 5; attempt++) {
            const server = attempt % 2 === 0 ? left : right;
            const response = await server.post(
              '/parent/activation-reviews',
              { code: 'ZZZZZ-ZZZZZ' },
              identity,
            );
            assert.equal(response.status, 409);
          }
          const exhausted = await right.post(
            '/parent/activation-reviews',
            { code: info.code },
            identity,
          );
          assert.equal(exhausted.status, 429);
          assert.equal(
            (await first.query('SELECT count(*)::int AS n FROM kidbot.activation_review')).rows[0]
              .n,
            0,
          );
        });
      });
    });
  });
});
