import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import express from 'express';
import { withControlDatabase } from './support/control-database.mjs';
import { createControlFamily } from './support/control-account-fixture.mjs';
import { createControlDevice } from './support/control-device-fixture.mjs';
import { createPrivacyRouter } from '../src/auth/privacyRoutes.ts';
import { createPrivacyWorker, reapplyDeletionJournal } from '../src/auth/privacyWorker.ts';
import { parentCookie, actionCookie, digestHandle, actionDigest } from '../src/auth/parentIdentity.ts';
import { controlErrorHandler } from '../src/auth/controlHttp.ts';
import { withControlTransaction } from '../src/auth/controlStore.ts';
import { revokeDevice } from '../src/auth/deviceRoutesSessions.ts';
import { admitControlJob, advanceControlJob, recordDeletion } from '../src/auth/controlWork.ts';

test('export and deletion require the owning parent and action proof, with scope-only status after logout', () =>
  withControlDatabase(async ({ first, second }) => {
    const owner = await createControlFamily(first),
      other = await createControlFamily(first);
    const issuedDevice = await createControlDevice(first, owner);
    let now = 100000;
    let ready = true;
    const token = randomBytes(32).toString('base64url');
    const session = (
      await first.query(
        `INSERT INTO kidbot.parent_session(parent_id,token_hash,security_epoch,
      authenticated_at_ms,idle_expires_at_ms,expires_at_ms) values($1,$2,1,100000,300000,400000) returning id`,
        [owner.parentId, digestHandle(token)],
      )
    ).rows[0].id;
    const proof = async (action, parts) =>
      (
        await first.query(
          `INSERT INTO kidbot.action_proof
      (parent_id,parent_session_id,action,payload_digest,verified_at_ms,expires_at_ms)
      values($1,$2,$3,$4,100000,200000) returning id`,
          [owner.parentId, session, action, actionDigest(action, parts)],
        )
      ).rows[0].id;
    const app = express();
    let onLargeChunk;
    app.use((_req, res, next) => {
      const write = res.write.bind(res);
      res.write = (chunk, ...args) => {
        if (Buffer.isBuffer(chunk) && chunk.length >= 65536 && onLargeChunk) return onLargeChunk(res);
        return write(chunk, ...args);
      };
      next();
    });
    app.use(
      '/parent',
      express.json(),
      createPrivacyRouter({ pool: second, now: () => now, attestStoreReady: async () => ready }),
    );
    app.use(controlErrorHandler);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = 'http://127.0.0.1:' + server.address().port + '/parent';
    const fetchParent = (path, body, cookie, key = randomUUID()) =>
      fetch(base + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          cookie: cookie ?? parentCookie + '=' + token,
          'idempotency-key': key,
          'content-type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    const ownerCookie = parentCookie + '=' + token + '; ' + actionCookie + '=';
    const scope = { scope: 'child', childId: owner.childId };
    try {
      assert.equal((await fetchParent('/exports', scope, '')).status, 401);
      assert.equal((await fetchParent('/exports', scope)).status, 403);
      assert(
        (
          await fetchParent(
            '/exports',
            { ...scope, childId: other.childId },
            ownerCookie + (await proof('privacy.export', ['child', owner.childId])),
          )
        ).status >= 400,
      );
      const credential = ownerCookie + (await proof('privacy.export', ['child', owner.childId]));
      assert.equal((await fetchParent('/exports', scope, credential)).status, 503);
      await first.query(
        `insert into kidbot.retention_policy
        (notice_id,evidence_digest,valid_from_ms,valid_until_ms) values($1,$2,0,400000)`,
        [owner.noticeId, randomBytes(32)],
      );
      const exported = await fetchParent(
        '/exports',
        scope,
        ownerCookie + (await proof('privacy.export', ['child', owner.childId])),
      );
      assert.equal(exported.status, 202);
      const { id } = await exported.json();
      ready = false;
      const quarantined = await fetchParent('/exports/' + id);
      assert.equal(quarantined.status, 503);
      assert(!(await quarantined.text()).includes(owner.childId));
      ready = true;
      const exportBody = await (await fetchParent('/exports/' + id)).text();
      assert(exportBody.includes(owner.childId));
      assert(!exportBody.includes(other.childId));
      assert(!exportBody.includes('credential_digest'));
      const processor = {
        processor: 'synthetic',
        project: 'owned',
        endpoint: 'execute',
        model: 'fixture',
        modality: 'text',
      };
      const approval = (
        await first.query(
          `INSERT INTO kidbot.processor_approval(notice_id,purpose,processor,project,endpoint,model,modality,
        evidence_digest,effective_at_ms,expires_at_ms) VALUES($1,'core_play','synthetic','owned','execute','fixture','text',$2,0,400000) RETURNING id`,
          [owner.noticeId, randomBytes(32)],
        )
      ).rows[0].id;
      const job = await admitControlJob(
        first,
        {
          ...owner,
          ...issuedDevice,
          processor,
          activity: 'voice',
          purpose: 'core_play',
          idempotencyKey: randomUUID(),
          inputDigest: randomBytes(32),
          deadlineMs: now + 60000,
        },
        () => now,
      );
      await advanceControlJob(first, job, 'queued', 'running', () => now);
      await advanceControlJob(first, job, 'running', 'completed', () => now);
      await first.query("insert into kidbot.job_processor_scope values($1,'execute',$2)", [job, approval]);
      await first.query('insert into kidbot.job_result values($1,$2,$3)', [
        job,
        JSON.stringify({ blocked: false, text: 'synthetic'.repeat(26000) }),
        now + 86400000,
      ]);
      let reached, unblock;
      let offered = 0;
      const atChunk = new Promise((resolve) => {
        reached = resolve;
      });
      onLargeChunk = (res) => {
        offered++;
        if (offered === 1) {
          unblock = () => res.emit('drain');
          reached();
          return false;
        }
        return true;
      };
      const interrupted = (await fetchParent('/exports/' + id)).text();
      const finished = assert.rejects(interrupted);
      await atChunk;
      try {
        await withControlTransaction(first, (c) =>
          revokeDevice(c, owner.parentId, issuedDevice.grantId, now, 'parent'),
        );
      } finally {
        unblock();
      }
      await finished;
      assert.equal(offered, 1, 'a blocked write must recheck the actual item before the next chunk');
      onLargeChunk = null;
      const boundDelete = ownerCookie + (await proof('privacy.delete', ['child', owner.childId, 1]));
      const deleteKey = randomUUID();
      const deleted = await fetchParent(
        '/deletions',
        { ...scope, expectedVersion: 1 },
        boundDelete,
        deleteKey,
      );
      assert.equal(deleted.status, 202);
      const retry = await fetchParent('/deletions', { ...scope, expectedVersion: 1 }, boundDelete, deleteKey);
      assert.equal(retry.status, 202);
      assert.equal((await first.query('select count(*) from kidbot.deletion_request')).rows[0].count, '1');
      const receipt = deleted.headers
        .getSetCookie()
        .find((v) => v.includes('kb-deletion='))
        .split(';')[0];
      assert((await fetchParent('/exports/' + id)).status >= 400);
      const progress = await (await fetchParent('/deletion-status', null, receipt)).json();
      assert.equal(progress.state, 'access_blocked');
      assert.equal((await fetchParent('/exports/' + id, null, receipt)).status, 401);
      let attempts = 0;
      const worker = createPrivacyWorker({
        attestStoreReady: async () => true,
        pool: first,
        now: () => now,
        processor: async (current) => {
          if (attempts++ === 0) throw new Error('outcome unknown');
          return { ...current, outcome: 'absent', evidence: randomBytes(32) };
        },
      });
      await worker.drain();
      assert.equal(
        (await first.query('select id from kidbot.child_profile where id=$1', [owner.childId])).rowCount,
        0,
      );
      assert.equal(
        (await first.query('select id from kidbot.child_profile where id=$1', [other.childId])).rowCount,
        1,
      );
      const partial = await (await fetchParent('/deletion-status', null, receipt)).json();
      assert(['awaiting_processors', 'purging_active'].includes(partial.state), partial.state);
      now += 7000000;
      await worker.drain();
      assert.equal(
        (await (await fetchParent('/deletion-status', null, receipt)).json()).state,
        'awaiting_backup_expiry',
      );
      const final = createPrivacyWorker({
        attestStoreReady: async () => true,
        pool: second,
        now: () => now,
        backups: async (current) => ({ ...current, outcome: 'confirmed', evidence: randomBytes(32) }),
      });
      await final.drain();
      assert.equal((await (await fetchParent('/deletion-status', null, receipt)).json()).state, 'completed');
    } finally {
      await new Promise((r) => server.close(r));
    }
  }));

test('restore reapplies an independently retained deletion journal before admitting restored accounts', () =>
  withControlDatabase(async ({ first: original, snapshot }) => {
    const owner = await createControlFamily(original);
    const other = await createControlFamily(original);
    await createControlDevice(original, owner);
    const restore = await snapshot();
    await withControlTransaction(original, (c) =>
      recordDeletion(c, { parentId: owner.parentId, childId: owner.childId, expectedVersion: 1 }, 130000),
    );
    const journal = (
      await original.query(`select parent_id "parentId",child_id "childId",security_epoch::int "securityEpoch",
      blocked_at_ms::int "blockedAtMs" from kidbot.deletion_tombstone`)
    ).rows;
    const { first } = await restore();
    assert.equal((await first.query('select count(*) from kidbot.deletion_tombstone')).rows[0].count, '0');
    assert.equal(
      (await first.query("select count(*) from kidbot.device_grant where state='active'")).rows[0].count,
      '1',
    );
    await reapplyDeletionJournal(first, journal, 140000);
    await reapplyDeletionJournal(first, journal, 140000);
    const row = (
      await first.query('select state,security_epoch from kidbot.child_profile where id=$1', [owner.childId])
    ).rows[0];
    assert.equal(row.state, 'deleting');
    assert(Number(row.security_epoch) >= journal[0].securityEpoch);
    assert.equal(
      (await first.query("select count(*) from kidbot.device_grant where state='active'")).rows[0].count,
      '0',
    );
    assert.equal(
      (await first.query('select state from kidbot.parent_account where id=$1', [other.parentId])).rows[0]
        .state,
      'locked',
    );
    assert.equal((await first.query('select count(*) from kidbot.deletion_request')).rows[0].count, '1');
  }));

test('account deletion removes local identifiers and cannot complete on an unbound processor reply', () =>
  withControlDatabase(async ({ first }) => {
    const owner = await createControlFamily(first);
    await createControlDevice(first, owner);
    await withControlTransaction(first, (c) =>
      recordDeletion(c, { parentId: owner.parentId, childId: null, expectedVersion: 1 }, 100001),
    );
    const worker = createPrivacyWorker({
      attestStoreReady: async () => true,
      pool: first,
      now: () => 100010,
      identity: async (c) => ({ ...c, outcome: 'confirmed', evidence: randomBytes(32) }),
      processor: async (c) => ({
        ...c,
        parentId: randomUUID(),
        outcome: 'absent',
        evidence: randomBytes(32),
      }),
    });
    await worker.drain();
    assert.equal((await first.query('select count(*) from kidbot.child_profile')).rows[0].count, '0');
    assert.equal((await first.query('select count(*) from kidbot.parent_account')).rows[0].count, '0');
    assert.equal((await first.query('select count(*) from kidbot.closed_identity')).rows[0].count, '1');
    assert.equal(
      (await first.query("select state from kidbot.deletion_step where component='processors'")).rows[0]
        .state,
      'retry_pending',
    );
  }));

test('concurrent component workers fence a delayed processor acknowledgement at the exact lease deadline', () =>
  withControlDatabase(async ({ first, second }) => {
    const owner = await createControlFamily(first);
    let now = 100001;
    await withControlTransaction(first, (c) =>
      recordDeletion(c, { parentId: owner.parentId, childId: owner.childId, expectedVersion: 1 }, now),
    );
    const local = createPrivacyWorker({ attestStoreReady: async () => true, pool: first, now: () => now });
    await local.drain();
    let entered, release;
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    const barrier = new Promise((resolve) => {
      release = resolve;
    });
    const fresh = Buffer.alloc(32, 1),
      stale = Buffer.alloc(32, 2);
    const paused = createPrivacyWorker({
      attestStoreReady: async () => true,
      pool: first,
      now: () => now,
      processor: async (scope) => {
        entered();
        await barrier;
        return { ...scope, outcome: 'confirmed', evidence: stale };
      },
    });
    const active = createPrivacyWorker({
      attestStoreReady: async () => true,
      pool: second,
      now: () => now,
      processor: async (scope) => ({ ...scope, outcome: 'absent', evidence: fresh }),
    });
    const pending = paused.runStep();
    try {
      await started;
      assert.equal(await active.runStep(), false);
      now += 60000;
      assert.equal(await active.runStep(), true);
    } finally {
      release();
      await pending;
    }
    const {
      rows: [row],
    } = await first.query(
      "SELECT state,attempts,evidence_digest FROM kidbot.deletion_step WHERE component='processors'",
    );
    assert.equal(row.state, 'acknowledged');
    assert.equal(row.attempts, 2);
    assert.deepEqual(row.evidence_digest, fresh);
  }));
