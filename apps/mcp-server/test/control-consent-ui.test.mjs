import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { once } from 'node:events';
import express from 'express';
import http from 'node:http';
import { withControlStack } from './support/control-stack.mjs';
import { withControlDatabase } from './support/control-database.mjs';
import {
  createControlParent,
  createConsentAttempt,
  settleFixtureReceipt,
} from './support/control-account-fixture.mjs';
import { createParentConsentRouter, dispatchNextVerification } from '../src/auth/consentRoutes.ts';
import { controlErrorHandler } from '../src/auth/controlHttp.ts';
import { actionDigest, digestHandle } from '../src/auth/parentIdentity.ts';

test('the first-party parent listener denies profile collection before parsing the submitted child fields', () =>
  withControlStack(async ({ first, parentOrigin, now }) => {
    const owner = await createControlParent(first, { nowMs: now() });
    const handle = randomBytes(32).toString('base64url');
    await first.query('UPDATE kidbot.parent_session SET token_hash=$2 WHERE id=$1', [
      owner.parentSessionId,
      digestHandle(handle),
    ]);
    const host = new URL(parentOrigin);
    function send(method, path, cookie, body = 'not JSON') {
      return new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: host.port,
            method,
            path: '/api/v1/parent/' + path,
            headers: {
              host: host.host,
              origin: parentOrigin,
              'content-type': 'application/json',
              ...(cookie ? { cookie } : {}),
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        req.on('error', reject);
        req.end(body);
      });
    }
    for (const [method, path] of [
      ['POST', 'children'],
      ['PATCH', 'children/' + randomUUID()],
    ]) {
      assert.equal(await send(method, path), 401);
      assert.equal(await send(method, path, '__Host-kb-parent=' + handle), 403);
    }
    assert.equal(
      await send(
        'POST',
        'step-up',
        '__Host-kb-parent=' + handle,
        JSON.stringify({
          action: 'profile.create',
          parts: [randomUUID(), '4-6', 'gold_owl', true, 'core_play'],
        }),
      ),
      403,
    );
    assert.equal((await first.query('SELECT browser_hash FROM kidbot.parent_login')).rowCount, 0);
    assert.equal((await first.query('SELECT id FROM kidbot.child_profile')).rowCount, 0);
  }));

for (const reason of ['expired', 'renewal_required'])
  test('profile renewal after ' + reason + ' uses fresh evidence and keeps withdrawal and edit fences', () =>
    withControlDatabase(async ({ first: db }) => {
      let time = 100000;
      const owner = await createControlParent(db, { nowMs: time });
      const handle = randomBytes(32).toString('base64url');
      await db.query('UPDATE kidbot.parent_session SET token_hash=$2 WHERE id=$1', [
        owner.parentSessionId,
        digestHandle(handle),
      ]);
      const purposes = ['core_play', 'metadata_history'];
      const firstAttempt = await createConsentAttempt(db, { ...owner, nowMs: time, purposes });
      const firstReceipt = await settleFixtureReceipt(db, firstAttempt, time, {
        validUntil: reason === 'expired' ? time + 100 : null,
      });
      const {
        rows: [player],
      } = await db.query('SELECT kidbot.create_child($1,$2,$3,$4,$5,$6) AS id', [
        owner.parentId,
        firstReceipt,
        '7-9',
        'blue_fox',
        purposes,
        time,
      ]);
      const d = {
        pool: db,
        now: () => time,
        jurisdiction: 'fixture-only',
        notice: { id: owner.noticeId, text: 'synthetic notice' },
        verifier: { issuer: 'synthetic-verifier' },
      };
      const app = express().use(express.json()).use(createParentConsentRouter(d)).use(controlErrorHandler);
      const server = app.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const base = 'http://127.0.0.1:' + server.address().port + '/parent';
        async function request(path, body, action, parts, method = body ? 'POST' : 'GET') {
          let cookie = '__Host-kb-parent=' + handle;
          if (action) {
            const proof = randomUUID();
            await db.query(
              `INSERT INTO kidbot.action_proof(id,parent_id,parent_session_id,action,payload_digest,verified_at_ms,expires_at_ms)
          VALUES($1,$2,$3,$4,$5,$6,$7)`,
              [
                proof,
                owner.parentId,
                owner.parentSessionId,
                action,
                actionDigest(action, parts),
                time,
                time + 120000,
              ],
            );
            cookie += '; __Host-kb-action=' + proof;
          }
          return fetch(base + path, {
            method,
            headers: { cookie, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
            body: body ? JSON.stringify(body) : undefined,
          });
        }
        const setup = async () => {
          const res = await request('/setup');
          assert.equal(res.status, 200);
          return res.json();
        };
        time += 100;
        if (reason === 'renewal_required') {
          const id = randomUUID();
          d.notice.id = id;
          await db.query(
            `INSERT INTO kidbot.notice_version(id,content_digest,policy_version,recipient_version,jurisdiction,method_version,published_at_ms)
        VALUES($1,$2,'policy-v2','recipient-v2','fixture-only','fixture-v1',$3)`,
            [id, createHash('sha256').update(d.notice.text).digest(), time],
          );
          await db.query('UPDATE kidbot.current_notice SET notice_id=$1 WHERE jurisdiction=$2', [
            id,
            d.jurisdiction,
          ]);
        }
        let current = await setup();
        assert.equal(current.attempts[0].state, reason);
        let child = current.children[0];
        assert.equal(child.state, 'suspended');
        assert.equal(child.permissions.core_play.state, reason);
        assert.deepEqual(child.bindings, {});
        const edit = async (version) =>
          request(
            '/children/' + player.id,
            { expectedVersion: version, ageBand: '10-12', preset: 'gold_owl' },
            'profile.update',
            [player.id, version, '10-12', 'gold_owl'],
            'PATCH',
          );
        assert.equal((await edit(child.version)).status, 403);
        assert.equal(
          (await db.query('SELECT age_band FROM kidbot.child_profile WHERE id=$1', [player.id])).rows[0]
            .age_band,
          '7-9',
        );
        const correlation = randomUUID(),
          attemptId = randomUUID();
        time++;
        await db.query(
          `INSERT INTO kidbot.consent_attempt(id,parent_id,parent_session_id,notice_id,purposes,verifier_issuer,
      correlation,method_version,account_epoch,consent_generation,notice_delivered_at_ms,accepted_at_ms,expires_at_ms)
      VALUES($1,$2,$3,$4,$5,'synthetic-verifier',$6,'fixture-v1',1,1,$7,$7,$8)`,
          [
            attemptId,
            owner.parentId,
            owner.parentSessionId,
            d.notice.id,
            purposes,
            correlation,
            time,
            time + 60000,
          ],
        );
        const newReceipt = await settleFixtureReceipt(
          db,
          { attemptId, parentId: owner.parentId, noticeId: d.notice.id, correlation, eventId: randomUUID() },
          time,
        );
        const enable = async (p, receiptId, version) =>
          request(
            '/children/' + player.id + '/purposes',
            { purpose: p, receiptId, expectedVersion: version },
            'profile.enable',
            [player.id, p, receiptId, version],
          );
        child = (await setup()).children[0];
        assert.equal(child.permissions.core_play.availableReceiptId, newReceipt);
        assert.equal((await enable('core_play', newReceipt, child.version)).status, 204);
        child = (await setup()).children[0];
        assert.equal(child.state, 'active');
        assert.equal((await enable('metadata_history', newReceipt, child.version)).status, 204);
        child = (await setup()).children[0];
        assert.equal((await edit(child.version)).status, 204);
        assert.equal((await edit(child.version)).status, 409);
        assert.equal(
          (
            await request('/children/' + player.id + '/consent-revocations', {
              purpose: 'metadata_history',
              expectedEpoch: child.bindings.metadata_history,
            })
          ).status,
          204,
        );
        child = (await setup()).children[0];
        assert.equal(child.permissions.metadata_history.state, 'revoked');
        assert.equal(child.permissions.metadata_history.availableReceiptId, null);
        assert.equal(child.permissions.core_play.state, 'verified');
        assert.equal((await enable('metadata_history', newReceipt, child.version)).status, 403);
        assert.equal(
          (await db.query('SELECT age_band FROM kidbot.child_profile WHERE id=$1', [player.id])).rows[0]
            .age_band,
          '10-12',
        );
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    }),
  );

test('a queued verifier request fences account deletion even while dispatch is acquiring its lock', () =>
  withControlDatabase(async ({ first: db, second }) => {
    const nowMs = 100000;
    const owner = await createControlParent(db, { nowMs });
    const { attemptId } = await createConsentAttempt(db, { ...owner, nowMs });
    await db.query('INSERT INTO kidbot.verification_dispatch(attempt_id,next_at_ms) VALUES($1,$2)', [
      attemptId,
      nowMs,
    ]);
    const gate = await second.connect();
    let begins = 0,
      pending;
    try {
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM kidbot.parent_account WHERE id=$1 FOR UPDATE', [owner.parentId]);
      pending = dispatchNextVerification({
        attestStoreReady: async () => true,
        pool: db,
        now: () => nowMs,
        verifier: {
          issuer: 'synthetic-verifier',
          begin: async () => {
            begins++;
          },
        },
      });
      const deadline = performance.now() + 10000;
      while (!begins) {
        const {
          rows: [wait],
        } = await gate.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS blocked`);
        if (wait.blocked) break;
        assert.ok(performance.now() < deadline, 'verifier dispatch did not observe the account lock');
        await gate.query('SELECT pg_stat_clear_snapshot()');
      }
      await gate.query("UPDATE kidbot.parent_account SET state='deleting' WHERE id=$1", [owner.parentId]);
      await gate.query('COMMIT');
      assert.equal(await pending, false);
      assert.equal(begins, 0);
    } finally {
      await gate.query('ROLLBACK');
      gate.release();
      await pending;
    }
  }));

test('a verifier outage records a retry and reuses the existing transaction when delivery resumes', () =>
  withControlDatabase(async ({ first: db }) => {
    let time = 100000;
    const calls = [];
    const owner = await createControlParent(db, { nowMs: time });
    const { attemptId } = await createConsentAttempt(db, { ...owner, nowMs: time });
    await db.query('INSERT INTO kidbot.verification_dispatch(attempt_id,next_at_ms) VALUES($1,$2)', [
      attemptId,
      time,
    ]);
    const d = {
      pool: db,
      now: () => time,
      verifier: {
        issuer: 'synthetic-verifier',
        begin: async (order) => {
          calls.push(order.attemptId);
          if (calls.length === 1) throw new Error('owned verifier offline');
        },
      },
    };
    d.attestStoreReady = async () => true;
    await assert.rejects(dispatchNextVerification(d), (err) => err.code === 'verification_unavailable');
    const {
      rows: [retry],
    } = await db.query(
      'SELECT next_at_ms,last_failure_at_ms FROM kidbot.verification_dispatch WHERE attempt_id=$1',
      [attemptId],
    );
    assert.equal(Number(retry.last_failure_at_ms), time);
    assert.equal(await dispatchNextVerification(d), false);
    time = Number(retry.next_at_ms);
    assert.equal(await dispatchNextVerification(d), true);
    assert.deepEqual(calls, [attemptId, attemptId]);
    assert.equal((await db.query('SELECT id FROM kidbot.verification_receipt')).rowCount, 0);
  }));
