import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { withControlDatabase } from './support/control-database.mjs';
import {
  createControlFamily,
  createConsentAttempt,
  settleFixtureReceipt,
} from './support/control-account-fixture.mjs';
import { createControlDevice } from './support/control-device-fixture.mjs';
import { withControlTransaction } from '../src/auth/controlStore.ts';
import { admitControlJob, advanceControlJob } from '../src/auth/controlWork.ts';

test('superseding obsolete consent advances authority without issuing withdrawal cleanup', () =>
  withControlDatabase(async ({ first, second }) => {
    const start = 100000,
      purposes = ['core_play', 'metadata_history'];
    const owner = await createControlFamily(first, { nowMs: start, purposes });
    const { grantId, sessionId } = await createControlDevice(first, owner);
    const processor = {
      processor: 'synthetic',
      project: 'renewal-fixture',
      endpoint: 'text',
      model: 'synthetic-v1',
      modality: 'text',
    };
    await first.query(
      `INSERT INTO kidbot.processor_approval(notice_id,purpose,processor,project,endpoint,model,modality,evidence_digest,effective_at_ms,expires_at_ms)
    VALUES($1,'core_play',$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        owner.noticeId,
        processor.processor,
        processor.project,
        processor.endpoint,
        processor.model,
        processor.modality,
        Buffer.alloc(32, 1),
        start,
        start + 10000,
      ],
    );
    const newJob = (now = start) =>
      admitControlJob(
        first,
        {
          parentId: owner.parentId,
          childId: owner.childId,
          grantId,
          sessionId,
          activity: 'story',
          purpose: 'core_play',
          idempotencyKey: randomUUID(),
          inputDigest: Buffer.alloc(32, 2),
          processor,
          deadlineMs: start + 5000,
        },
        () => now,
      );
    const running = await newJob(),
      completed = await newJob();
    for (const id of [running, completed])
      assert.equal(await advanceControlJob(first, id, 'queued', 'running', () => start), true);
    assert.equal(await advanceControlJob(first, completed, 'running', 'completed', () => start), true);
    await first.query(
      `INSERT INTO kidbot.private_asset(parent_id,child_id,grant_id,job_id,created_at_ms,expires_at_ms)
    VALUES($1,$2,$3,$4,$5,$6)`,
      [owner.parentId, owner.childId, grantId, running, start, start + 9000],
    );
    await first.query(
      `INSERT INTO kidbot.history_event(parent_id,child_id,grant_id,job_id,history_consent_epoch,outcome,created_at_ms,expires_at_ms)
    VALUES($1,$2,$3,$4,1,'completed',$5,$6)`,
      [owner.parentId, owner.childId, grantId, completed, start, start + 9000],
    );

    await first.query(
      `UPDATE kidbot.consent_attempt a SET state='renewal_required' FROM kidbot.verification_receipt r
    WHERE r.id=$1 AND r.attempt_id=a.id`,
      [owner.receiptId],
    );
    const at = start + 100;
    const attempt = await createConsentAttempt(first, { ...owner, nowMs: at, purposes });
    const receipt = await settleFixtureReceipt(first, attempt, at);
    for (const purpose of purposes) {
      await withControlTransaction(first, async (c) => {
        const {
          rows: [profile],
        } = await c.query(
          'SELECT version FROM kidbot.child_profile WHERE parent_id=$1 AND id=$2 FOR UPDATE',
          [owner.parentId, owner.childId],
        );
        await c.query(
          `UPDATE kidbot.consent_binding SET ended_at_ms=$4,superseding_receipt_id=$5
        WHERE parent_id=$1 AND child_id=$2 AND purpose=$3 AND ended_at_ms IS NULL`,
          [owner.parentId, owner.childId, purpose, at, receipt],
        );
        await c.query('SELECT kidbot.bind_child_purpose($1,$2,$3,$4,$5,$6)', [
          owner.parentId,
          owner.childId,
          purpose,
          receipt,
          profile.version,
          at,
        ]);
      });
      const {
        rows: [current],
      } = await second.query(
        'SELECT receipt_id,security_epoch FROM kidbot.effective_child_consent($1,$2,$3,$4)',
        [owner.parentId, owner.childId, purpose, at],
      );
      assert.equal(current.receipt_id, receipt);
      assert.equal(Number(current.security_epoch), 2);
    }
    const effects = async () =>
      (
        await second.query(
          `SELECT
    (SELECT state FROM kidbot.device_grant WHERE id=$1) AS grant_state,
    (SELECT state FROM kidbot.play_session WHERE id=$2) AS session_state,
    (SELECT state FROM kidbot.generation_job WHERE id=$3) AS running_job,
    (SELECT state FROM kidbot.generation_job WHERE id=$4) AS completed_job,
    (SELECT state FROM kidbot.private_asset WHERE job_id=$3) AS asset,
    (SELECT count(*)::int FROM kidbot.audit_event WHERE child_id=$5 AND action='consent_revoked') AS withdrawals,
    (SELECT count(*)::int FROM kidbot.outbox_event WHERE child_id=$5 AND kind='history_withdrawn') AS history_purges,
    (SELECT count(*)::int FROM kidbot.history_event WHERE job_id=$4) AS history`,
          [grantId, sessionId, running, completed, owner.childId],
        )
      ).rows[0];
    assert.deepEqual(await effects(), {
      grant_state: 'active',
      session_state: 'active',
      running_job: 'running',
      completed_job: 'completed',
      asset: 'reserved',
      withdrawals: 0,
      history_purges: 0,
      history: 1,
    });
    assert.equal(
      await advanceControlJob(second, running, 'running', 'completed', () => at),
      false,
      'old job may not commit under new consent',
    );
    await assert.rejects(newJob(at), 'old grant and session may not admit a job under new consent');
    const withdraw = (purpose) =>
      first.query('SELECT kidbot.withdraw_child_purpose($1,$2,$3,$4,$5)', [
        owner.parentId,
        owner.childId,
        purpose,
        2,
        at + 1,
      ]);
    await withdraw('metadata_history');
    assert.equal((await effects()).history_purges, 1);
    assert.equal((await effects()).grant_state, 'active');
    await withdraw('core_play');
    assert.deepEqual(await effects(), {
      grant_state: 'revoked',
      session_state: 'revoked',
      running_job: 'withheld',
      completed_job: 'withheld',
      asset: 'purge_pending',
      withdrawals: 2,
      history_purges: 1,
      history: 1,
    });
  }));
