import test from 'node:test';
import assert from 'node:assert/strict';
import { withControlDatabase } from './support/control-database.mjs';
import { createControlParent, createConsentAttempt } from './support/control-account-fixture.mjs';

test('operations report exposes aggregate counts and delays with no identifying columns', () =>
  withControlDatabase(async ({ first }) => {
    const { rows, fields } = await first.query('SELECT * FROM kidbot.control_backlog(100000)');
    assert.deepEqual(
      fields.map((f) => f.name),
      ['queue', 'pending', 'overdue', 'expired_leases', 'oldest_overdue_ms'],
    );
    assert.deepEqual(rows.map((r) => r.queue).sort(), [
      'consent_verification',
      'deletion',
      'outbox',
      'play',
    ]);
    assert.ok(rows.every((r) => Number(r.pending) === 0 && Number(r.oldest_overdue_ms) === 0));
    const parent = await createControlParent(first, { nowMs: 100000 });
    const { attemptId } = await createConsentAttempt(first, { ...parent, nowMs: 100000 });
    await first.query(
      'INSERT INTO kidbot.verification_dispatch(attempt_id,next_at_ms,lease_id,lease_until_ms) VALUES($1,100000,gen_random_uuid(),101000)',
      [attemptId],
    );
    const {
      rows: [due],
    } = await first.query(
      "SELECT * FROM kidbot.control_backlog(101020) WHERE queue='consent_verification'",
    );
    assert.deepEqual(
      [due.pending, due.overdue, due.expired_leases, due.oldest_overdue_ms].map(Number),
      [1, 1, 1, 20],
    );
  }));
