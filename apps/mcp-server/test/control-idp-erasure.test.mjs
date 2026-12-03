import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { withControlStack } from './support/control-stack.mjs';
import { withControlTransaction } from '../src/auth/controlStore.ts';
import { recordDeletion } from '../src/auth/controlWork.ts';

async function providerGrant(identity, parentOrigin, actor, now) {
  const callback = new URL('/api/v1/parent/callback', parentOrigin).href;
  const started = now();
  const { challenge, authorizationUrl } = await identity.oidc.begin(callback);
  const authorize = await fetch(authorizationUrl);
  const transaction = (await authorize.text()).match(/name="transaction" value="([^"]+)"/)?.[1];
  // A removed actor may no longer appear on the page. A remaining parent can still use the neutral transaction.
  assert.ok(transaction);
  const verified = await fetch(identity.issuer + '/verify', {
    method: 'POST',
    body: new URLSearchParams({ actor, transaction }),
  });
  const form = new URLSearchParams(
    [...(await verified.text()).matchAll(/name="([^"]+)" value="([^"]+)"/g)].map((m) => [m[1], m[2]]),
  );
  return {
    status: verified.status,
    exchange: () => identity.oidc.complete(callback, form, challenge, started, now()),
  };
}

async function mappedParent(db, identity, ms) {
  const parentId = randomUUID(),
    parentSessionId = randomUUID(),
    attemptId = randomUUID(),
    correlation = randomUUID();
  const {
    rows: [notice],
  } = await db.query(
    'SELECT n.* FROM kidbot.current_notice c JOIN kidbot.notice_version n ON n.id=c.notice_id',
  );
  await db.query(
    `INSERT INTO kidbot.parent_account(id,state,jurisdiction,notice_contact_ciphertext,contact_verified_at_ms,created_at_ms)
    VALUES($1,'active',$2,$3,$4,$4)`,
    [parentId, notice.jurisdiction, randomBytes(32), ms],
  );
  await db.query(
    'INSERT INTO kidbot.parent_identity(issuer,subject,parent_id,linked_at_ms) VALUES($1,$2,$3,$4)',
    [identity.issuer, identity.subject, parentId, ms],
  );
  await db.query(
    `INSERT INTO kidbot.parent_session(id,parent_id,token_hash,security_epoch,authenticated_at_ms,idle_expires_at_ms,expires_at_ms)
    VALUES($1,$2,$3,1,$4,$5,$6)`,
    [parentSessionId, parentId, randomBytes(32), ms, ms + 300000, ms + 600000],
  );
  await db.query(
    `INSERT INTO kidbot.consent_attempt(id,parent_id,parent_session_id,notice_id,purposes,verifier_issuer,correlation,method_version,
    account_epoch,consent_generation,notice_delivered_at_ms,accepted_at_ms,expires_at_ms)
    VALUES($1,$2,$3,$4,'{core_play}','owned-erasure-fixture',$5,$6,1,1,$7,$7,$8)`,
    [attemptId, parentId, parentSessionId, notice.id, correlation, notice.method_version, ms, ms + 60000],
  );
  const {
    rows: [r],
  } = await db.query(
    `SELECT kidbot.settle_consent($1,$2,$3,'owned-erasure-fixture',$4,$5,'verified','local-only',$6,$7,NULL,$7) AS id`,
    [attemptId, parentId, notice.id, correlation, randomUUID(), randomBytes(32), ms],
  );
  const child = async () =>
    (
      await db.query("SELECT kidbot.create_child($1,$2,'7-9','blue_fox','{core_play}',$3) AS id", [
        parentId,
        r.id,
        ms,
      ])
    ).rows[0].id;
  return { parentId, child };
}

test('owned IdP erasure removes only the mapped parent, including previously granted codes and pending factors', () =>
  withControlStack(async ({ first: db, identity, parentOrigin, now, pump }) => {
    const grant = (actor) => providerGrant(identity, parentOrigin, actor, now);
    const subjects = await Promise.all(['A', 'B'].map(async (x) => (await grant(x)).exchange()));
    const [a, b] = await Promise.all(subjects.map((x) => mappedParent(db, x, now())));
    const [child, sibling, otherChild] = await Promise.all([a.child(), a.child(), b.child()]);
    const erase = async (parentId, childId, expectedVersion = 1) => {
      const id = await withControlTransaction(db, (c) =>
        recordDeletion(c, { parentId, childId, expectedVersion }, now()),
      );
      await pump();
      return id;
    };
    await erase(a.parentId, child);
    assert.equal(
      (
        await db.query('SELECT id FROM kidbot.child_profile WHERE id=ANY($1::uuid[])', [
          [sibling, otherChild],
        ])
      ).rowCount,
      2,
    );
    const [oldA, oldB] = await Promise.all(['A', 'B'].map(grant));
    assert.equal(oldA.status, 200);
    assert.equal(oldB.status, 200);
    const factors = subjects.map((s) => ({
      issuer: s.issuer,
      subject: s.subject,
      transactionId: randomUUID(),
      operation: 'add',
    }));
    await Promise.all(factors.map((f) => identity.factors.begin(f)));
    const deletion = await erase(a.parentId, null);
    const {
      rows: [evidence],
    } = await db.query(
      "SELECT state,evidence_digest FROM kidbot.deletion_step WHERE deletion_id=$1 AND component='identity'",
      [deletion],
    );
    assert.equal(evidence.state, 'acknowledged');
    assert.equal(evidence.evidence_digest.length, 32);
    assert.equal(
      (await db.query('SELECT state FROM kidbot.deletion_request WHERE id=$1', [deletion])).rows[0].state,
      'completed',
    );
    await assert.rejects(oldA.exchange());
    assert.equal((await grant('A')).status, 403);
    assert.equal((await oldB.exchange()).subject, subjects[1].subject);
    assert.equal((await (await grant('B')).exchange()).subject, subjects[1].subject);
    const factor = (op) =>
      fetch(identity.issuer + '/factors', {
        method: 'POST',
        redirect: 'manual',
        body: new URLSearchParams({ id: op.transactionId }),
      });
    assert.equal((await factor(factors[0])).status, 404);
    assert.equal((await factor(factors[1])).status, 303);
    assert.equal(await identity.factors.confirmed(factors[0]), null);
    assert.equal((await identity.factors.confirmed(factors[1])).subject, subjects[1].subject);
    await assert.rejects(identity.factors.begin({ ...factors[0], transactionId: randomUUID() }));
    assert.equal(
      (await db.query('SELECT parent_id FROM kidbot.parent_identity WHERE parent_id=$1', [a.parentId]))
        .rowCount,
      0,
    );
    assert.deepEqual(
      (await db.query('SELECT issuer,subject FROM kidbot.parent_identity WHERE parent_id=$1', [b.parentId]))
        .rows,
      [{ issuer: subjects[1].issuer, subject: subjects[1].subject }],
    );
    assert.equal(
      (
        await db.query('SELECT id FROM kidbot.child_profile WHERE parent_id=$1 AND id=$2', [
          b.parentId,
          otherChild,
        ])
      ).rowCount,
      1,
    );
  }));

test('an unrecognized provider binding leaves erasure unresolved and both owned actors intact', () =>
  withControlStack(async ({ first: db, identity, parentOrigin, now, pump }) => {
    const wrong = await mappedParent(
      db,
      { issuer: 'https://other-issuer.invalid', subject: 'synthetic-parent-A' },
      now(),
    );
    const deletion = await withControlTransaction(db, (c) =>
      recordDeletion(c, { parentId: wrong.parentId, childId: null, expectedVersion: 1 }, now()),
    );
    await pump();
    const {
      rows: [step],
    } = await db.query(
      "SELECT state,evidence_digest FROM kidbot.deletion_step WHERE deletion_id=$1 AND component='identity'",
      [deletion],
    );
    assert.equal(step.state, 'retry_pending');
    assert.equal(step.evidence_digest, null);
    for (const actor of ['A', 'B']) {
      const grant = await providerGrant(identity, parentOrigin, actor, now);
      assert.equal((await grant.exchange()).subject, 'synthetic-parent-' + actor);
    }
  }));
