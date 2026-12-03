import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { withControlDatabase } from './support/control-database.mjs';
import { createControlFamily } from './support/control-account-fixture.mjs';
import { createControlDevice } from './support/control-device-fixture.mjs';
import {
  recordDeletion,
  claimControlEvent,
  finishControlEvent,
  retryControlEvent,
  admitControlJob,
  advanceControlJob,
  findProcessorApproval,
} from '../src/auth/controlWork.ts';
import { withControlTransaction } from '../src/auth/controlStore.ts';

const time = 100_000;
const acceptDeletion = (pool, scope, nowMs) =>
  withControlTransaction(pool, (client) => recordDeletion(client, scope, nowMs));
const processor = Object.freeze({
  processor: 'synthetic',
  project: 'owned-test',
  endpoint: 'text',
  model: 'synthetic-v1',
  modality: 'text',
});

test('deletion denial, tombstone, audit, tasks and wake-up share one commit', () =>
  withControlDatabase(async ({ first, second }) => {
    const owner = await createControlFamily(first);
    const alien = await createControlFamily(first);
    const request = { parentId: owner.parentId, childId: owner.childId, expectedVersion: 1 };
    await assert.rejects(acceptDeletion(first, { ...request, parentId: alien.parentId }, time));
    assert.equal((await first.query('select count(*) from kidbot.deletion_request')).rows[0].count, '0');
    // Force the final write to fail. No preceding denial or tombstone may escape the transaction.
    await first.query(
      "alter table kidbot.outbox_event add constraint simulated_outbox_fault check (kind <> 'deletion_requested')",
    );
    await assert.rejects(acceptDeletion(first, request, time));
    const readChild = (pool, childId) =>
      pool.query('select state,security_epoch from kidbot.child_profile where id=$1', [childId]);
    assert.equal((await readChild(second, owner.childId)).rows[0].state, 'active');
    assert.equal((await second.query('select count(*) from kidbot.deletion_tombstone')).rows[0].count, '0');
    await first.query('alter table kidbot.outbox_event drop constraint simulated_outbox_fault');
    const id = await acceptDeletion(first, request, time);
    assert.equal(await acceptDeletion(second, request, time + 1), id);
    const denied = (await readChild(second, owner.childId)).rows[0];
    assert.equal(denied.state, 'deleting');
    assert.equal(Number(denied.security_epoch), 2);
    assert.equal((await readChild(second, alien.childId)).rows[0].state, 'active');
    for (const table of ['deletion_tombstone', 'deletion_request', 'outbox_event']) {
      assert.equal((await second.query('select count(*) from kidbot.' + table)).rows[0].count, '1', table);
    }
    assert.equal(
      (await second.query("select count(*) from kidbot.audit_event where action='deletion_requested'"))
        .rows[0].count,
      '1',
    );
    const steps = await second.query(
      'select component,state from kidbot.deletion_step where deletion_id=$1',
      [id],
    );
    assert.deepEqual(steps.rows.map((step) => step.component).sort(), [
      'active_store',
      'backups',
      'private_objects',
      'processors',
    ]);
    assert(steps.rows.every((step) => step.state === 'pending'));
    await assert.rejects(
      first.query('update kidbot.deletion_request set child_id=$1 where id=$2', [alien.childId, id]),
    );
  }));

test('verified receipt and purpose withdrawal yield immutable evidence and a purpose-scoped cleanup wake-up', () =>
  withControlDatabase(async ({ first, second }) => {
    const family = await createControlFamily(first, { purposes: ['core_play', 'metadata_history'] });
    const audit = await second.query(
      "select id,target_id from kidbot.audit_event where action='consent_verified' and parent_id=$1",
      [family.parentId],
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].target_id, family.receiptId);
    await assert.rejects(
      first.query('update kidbot.audit_event set target_id=$1 where id=$2', [randomUUID(), audit.rows[0].id]),
    );
    await first.query("select kidbot.withdraw_child_purpose($1,$2,'metadata_history',1,$3)", [
      family.parentId,
      family.childId,
      time + 1,
    ]);
    const lease = await claimControlEvent(second, time + 1, 30);
    assert.equal(lease.kind, 'history_withdrawn');
    assert.equal(lease.purpose, 'metadata_history');
    assert.equal(lease.childId, family.childId);
    assert.equal(
      (
        await first.query("select count(*) from kidbot.effective_child_consent($1,$2,'core_play',$3)", [
          family.parentId,
          family.childId,
          time + 1,
        ])
      ).rows[0].count,
      '1',
    );
  }));

test('a crashed worker loses its lease at the exact boundary; stale ack and retry cannot consume work', () =>
  withControlDatabase(async ({ first, second }) => {
    const { parentId, childId } = await createControlFamily(first);
    const id = await acceptDeletion(first, { parentId, childId, expectedVersion: 1 }, time);
    const lease = await claimControlEvent(first, time, 30);
    assert.equal(lease.deletionId, id);
    assert.equal(await claimControlEvent(second, time + 29, 30), null);
    assert.equal(await finishControlEvent(first, lease, time + 30), false);
    const replacement = await claimControlEvent(second, time + 30, 30);
    assert.equal(replacement.id, lease.id);
    assert.notEqual(replacement.token, lease.token);
    assert.equal(await retryControlEvent(first, lease, time + 31, 50), false);
    assert.equal(await finishControlEvent(first, lease, time + 31), false);
    assert.equal(await retryControlEvent(second, replacement, time + 31, 50), true);
    assert.equal(await claimControlEvent(first, time + 80, 30), null);
    const final = await claimControlEvent(first, time + 81, 30);
    assert.equal(await finishControlEvent(first, final, time + 82), true);
    assert.equal(await claimControlEvent(second, time + 83, 30), null);
    assert.equal(
      (await first.query('select state from kidbot.deletion_request where id=$1', [id])).rows[0].state,
      'access_blocked',
    );
  }));

test('SKIP LOCKED keeps another instance from claiming a work item held by an open transaction', () =>
  withControlDatabase(async ({ first, second }) => {
    const { parentId, childId } = await createControlFamily(first);
    await acceptDeletion(first, { parentId, childId, expectedVersion: 1 }, time);
    const client = await first.connect();
    try {
      await client.query('begin');
      await client.query('select id from kidbot.outbox_event for update');
      assert.equal(await claimControlEvent(second, time, 10), null);
      await client.query('rollback');
    } finally {
      client.release(true);
    }
    assert(await claimControlEvent(second, time, 10));
  }));

test('processor scope, job association, idempotency and live epoch fence survive a second instance', () =>
  withControlDatabase(async ({ first, second }) => {
    const family = await createControlFamily(first);
    const { grantId, sessionId } = await createControlDevice(first, family);
    const other = await createControlFamily(first);
    const request = {
      parentId: family.parentId,
      childId: family.childId,
      grantId,
      sessionId,
      activity: 'voice',
      purpose: 'core_play',
      idempotencyKey: randomUUID(),
      inputDigest: Buffer.alloc(32, 1),
      processor,
      deadlineMs: time + 900,
    };
    assert.equal(
      await findProcessorApproval(first, family.noticeId, 'core_play', processor, () => time),
      null,
    );
    await assert.rejects(admitControlJob(first, request, () => time));
    const approved = await first.query(
      `insert into kidbot.processor_approval
      (notice_id,purpose,processor,project,endpoint,model,modality,evidence_digest,effective_at_ms,expires_at_ms)
      values ($1,'core_play','synthetic','owned-test','text','synthetic-v1','text',$2,$3,$4) returning id`,
      [family.noticeId, Buffer.alloc(32, 5), time, time + 1000],
    );
    assert.equal(
      await findProcessorApproval(second, family.noticeId, 'core_play', processor, () => time),
      approved.rows[0].id,
    );
    assert.equal(
      await findProcessorApproval(second, family.noticeId, 'core_play', processor, () => time + 1000),
      null,
    );
    for (const key of Object.keys(processor)) {
      assert.equal(
        await findProcessorApproval(
          second,
          family.noticeId,
          'core_play',
          { ...processor, [key]: 'different' },
          () => time,
        ),
        null,
      );
    }
    await assert.rejects(admitControlJob(first, { ...request, parentId: other.parentId }, () => time));
    const job = await admitControlJob(first, request, () => time);
    assert.equal(await admitControlJob(second, request, () => time), job);
    await assert.rejects(
      admitControlJob(second, { ...request, inputDigest: Buffer.alloc(32, 2) }, () => time),
    );
    const blocked = await first.connect();
    try {
      await blocked.query('begin');
      await blocked.query('select id from kidbot.processor_approval where id=$1 for update', [
        approved.rows[0].id,
      ]);
      let instant = time;
      const dispatch = advanceControlJob(second, job, 'queued', 'running', () => instant);
      // Observe the database lock before moving the shared deterministic clock.
      const until = performance.now() + 9000;
      for (;;) {
        await blocked.query('select pg_stat_clear_snapshot()');
        const waits = await blocked.query(
          "select exists(select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock') as blocked",
        );
        if (waits.rows[0].blocked) break;
        assert(performance.now() < until, 'worker must reach processor lock');
      }
      instant = request.deadlineMs;
      await blocked.query('commit');
      assert.equal(await dispatch, false, 'time spent waiting for a processor lock consumes job lifetime');
    } finally {
      await blocked.query('rollback');
      blocked.release();
    }
    assert.equal(await advanceControlJob(first, job, 'queued', 'running', () => time), true);
    const asset = await second.query(
      `insert into kidbot.private_asset
      (parent_id,child_id,grant_id,job_id,created_at_ms,expires_at_ms) values ($1,$2,$3,$4,$5,$6) returning id`,
      [family.parentId, family.childId, grantId, job, time, time + 1000],
    );
    await assert.rejects(
      first.query('update kidbot.generation_job set child_id=$1 where id=$2', [other.childId, job]),
    );
    await acceptDeletion(
      second,
      { parentId: family.parentId, childId: family.childId, expectedVersion: 1 },
      time + 1,
    );
    assert.equal(await advanceControlJob(first, job, 'running', 'completed', () => time + 2), false);
    await assert.rejects(
      second.query("update kidbot.generation_job set state='running',version=version+1 where id=$1", [job]),
    );
    await assert.rejects(
      second.query("update kidbot.private_asset set state='available' where id=$1", [asset.rows[0].id]),
    );
    await assert.rejects(admitControlJob(first, request, () => time + 2));
  }));
