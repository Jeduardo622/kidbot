import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { withControlDatabase } from './support/control-database.mjs';
import { createControlParent } from './support/control-account-fixture.mjs';
import { requireParent, consumeParentAction, actionDigest } from '../src/auth/parentIdentity.ts';
import { withControlTransaction } from '../src/auth/controlStore.ts';
import express from 'express';
import { controlBoundary, controlErrorHandler } from '../src/auth/controlHttp.ts';
import { createParentIdentityRouter } from '../src/auth/parentIdentityRoutes.ts';
import { deliverNextParentMail, enqueueParentMail } from '../src/auth/parentIdentityServices.ts';
import { startSyntheticIdentity } from './support/control-identity-fixture.mjs';

const handle = () => randomBytes(32).toString('base64url');
const now = 100000;
const header = (cookie) => ({ headers: { cookie } });
const denied = (error) => error.status === 401 || error.status === 403;

test('only a current opaque parent cookie authorizes the original account and exact single-use action', async () => {
  await withControlDatabase(async ({ first, second }) => {
    const owner = await createControlParent(first);
    const credential = handle();
    const session = randomUUID();
    const action = 'device.activate';
    const parts = [randomUUID(), 1, randomUUID()];
    const proof = randomUUID();
    await first.query(
      `INSERT INTO kidbot.parent_session
      (id,parent_id,token_hash,security_epoch,authenticated_at_ms,idle_expires_at_ms,expires_at_ms)
      VALUES($1,$2,$3,1,$4,$5,$6)`,
      [
        session,
        owner.parentId,
        createHash('sha256').update(credential).digest(),
        now,
        now + 300000,
        now + 600000,
      ],
    );
    await first.query(
      `INSERT INTO kidbot.action_proof(id,parent_id,parent_session_id,action,payload_digest,verified_at_ms,expires_at_ms)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [proof, owner.parentId, session, action, actionDigest(action, parts), now, now + 120000],
    );
    const cookie = '__Host-kb-parent=' + credential;
    for (const wrong of [
      '__Host-kb-play=' + credential,
      '__Host-kb-action=' + proof,
      cookie + '; ' + cookie,
      '__Host-kb-parent=' + handle(),
    ]) {
      await assert.rejects(
        withControlTransaction(first, (client) => requireParent(client, header(wrong), now)),
        denied,
      );
    }
    const req = header(cookie + '; __Host-kb-action=' + proof);
    await assert.rejects(
      withControlTransaction(second, async (client) => {
        const p = await requireParent(client, req, now);
        await consumeParentAction(client, req, p, action, [...parts, 'another resource'], now);
      }),
      denied,
    );
    const consume = (db) =>
      withControlTransaction(db, async (client) => {
        const p = await requireParent(client, req, now);
        assert.equal(p.parentId, owner.parentId);
        await consumeParentAction(client, req, p, action, parts, now);
      });
    const consumed = await Promise.allSettled([consume(first), consume(second)]);
    assert.equal(consumed.filter((item) => item.status === 'fulfilled').length, 1);
    await assert.rejects(
      withControlTransaction(first, (client) => requireParent(client, req, now + 600000)),
      denied,
    );
  });
});

async function withIdentityApp(fn) {
  await withControlDatabase(async ({ first }) => {
    const app = express();
    const server = await new Promise((resolve, reject) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
      s.once('error', reject);
    });
    const parentOrigin = 'http://127.0.0.1:' + server.address().port;
    let t = Date.now();
    const now = () => t;
    let idp;
    try {
      idp = await startSyntheticIdentity({ parentOrigin, now });
      const d = {
        ...idp,
        pool: first,
        now,
        parentOrigin,
        playOrigin: 'http://localhost',
        jurisdiction: 'fixture-only',
        identityKeys: { encryption: randomBytes(32), index: randomBytes(32) },
      };
      app.use(
        '/api/v1',
        controlBoundary(parentOrigin, true),
        express.json(),
        createParentIdentityRouter(d),
        controlErrorHandler,
      );
      function browser() {
        const cookies = new Map();
        const request = async (path, body, extra = {}) => {
          const res = await fetch(parentOrigin + '/api/v1/parent/' + path, {
            method: body === undefined ? 'GET' : 'POST',
            redirect: 'manual',
            headers: {
              cookie: [...cookies].map(([k, v]) => k + '=' + v).join('; '),
              origin: parentOrigin,
              ...(body === undefined ? {} : { 'content-type': 'application/json' }),
              ...extra,
            },
            body:
              body === undefined
                ? undefined
                : typeof body === 'string'
                  ? body
                  : JSON.stringify(body),
          });
          for (const field of res.headers.getSetCookie()) {
            const [name, val] = field.split(';')[0].split('=');
            if (val) cookies.set(name, val);
            else cookies.delete(name);
          }
          return res;
        };
        const ceremony = async (actor = 'A', payload = null, afterStart) => {
          const start = await request(
            payload ? 'step-up' : 'login',
            payload ?? { sharedDevice: true },
          );
          assert.equal(start.status, 200);
          const { authorizationUrl } = await start.json();
          const consentPage = await fetch(authorizationUrl);
          const html = await consentPage.text();
          const transaction = html.match(/name="transaction" value="([^"]+)"/)[1];
          const returned = await fetch(idp.issuer + '/verify', {
            method: 'POST',
            body: new URLSearchParams({ transaction, actor }),
          });
          const form = new URLSearchParams(
            [...(await returned.text()).matchAll(/name="([^"]+)" value="([^"]+)"/g)].map((m) => [
              m[1],
              m[2],
            ]),
          );
          const headers = {
            'content-type': 'application/x-www-form-urlencoded',
            origin: idp.issuer,
          };
          if (afterStart) await afterStart(form, headers);
          return request('callback', form.toString(), headers);
        };
        return { request, ceremony, cookies };
      }
      await fn({
        browser,
        d,
        db: first,
        idp,
        advance: (ms) => {
          t += ms;
        },
      });
    } finally {
      await idp?.close();
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    }
  });
}

test('real OIDC form POST validates signature, issuer, audience, nonce, assurance, state and browser binding', async () => {
  await withIdentityApp(async ({ browser, idp, db }) => {
    const b = browser();
    for (const [claims, badSignature] of [
      [{}, true],
      [{ iss: 'https://wrong.example.invalid' }],
      [{ aud: 'wrong-client' }],
      [{ nonce: 'wrong-nonce' }],
      [{ acr: 'weak' }],
      [{ amr: ['mail'] }],
      [{ email_verified: false }],
    ]) {
      idp.setNextClaims(claims, badSignature);
      assert.equal((await b.ceremony()).status, 401);
    }
    assert.equal(
      (await db.query('SELECT count(*)::int AS n FROM kidbot.parent_identity')).rows[0].n,
      0,
    );
    assert.equal((await b.ceremony('A', null, (form) => form.set('state', 'wrong'))).status, 401);
    assert.equal((await b.ceremony('A', null, () => b.cookies.clear())).status, 401);
    assert.equal((await b.ceremony()).status, 303);
    assert.equal((await b.request('me')).status, 200);
    const old = b.cookies.get('__Host-kb-parent');
    assert.equal((await b.ceremony()).status, 303);
    assert.ok(
      b.cookies.get('__Host-kb-parent') !== old,
      'fresh login must rotate the parent handle',
    );
    assert.equal(
      (await b.request('me', undefined, { cookie: '__Host-kb-parent=' + old })).status,
      401,
    );
    const proof = await b.ceremony('B', { action: 'identity.recovery-code', parts: [] });
    assert.equal(proof.status, 403);
    assert.equal((await b.request('recovery-codes', {})).status, 403);
    assert.equal(
      (await db.query('SELECT count(*)::int AS n FROM kidbot.parent_identity')).rows[0].n,
      1,
    );
    const beforeStepUp = b.cookies.get('__Host-kb-parent');
    assert.equal(
      (await b.ceremony('A', { action: 'identity.recovery-code', parts: [] })).status,
      303,
    );
    assert.ok(
      b.cookies.get('__Host-kb-parent') !== beforeStepUp,
      'successful step-up must rotate the parent handle',
    );
    assert.equal(
      (await b.request('me', undefined, { cookie: '__Host-kb-parent=' + beforeStepUp })).status,
      401,
    );
    assert.deepEqual(await (await b.request('action')).json(), {
      action: 'identity.recovery-code',
      parts: [],
    });
    assert.equal((await b.request('recovery-codes', {})).status, 200);
    assert.equal(await (await b.request('action')).json(), null);
    assert.equal((await b.request('logout', {})).status, 204);
    assert.equal((await b.request('me')).status, 401);
  });
});

test('restricted two-evidence recovery requires same-subject replacement, cooling and fresh login', async () => {
  await withIdentityApp(async ({ browser, d, db, idp, advance }) => {
    const parent = browser(),
      r = browser();
    assert.equal((await parent.ceremony()).status, 303);
    const {
      rows: [before],
    } = await db.query('SELECT id,security_epoch FROM kidbot.parent_account');
    assert.equal(
      (await parent.ceremony('A', { action: 'identity.recovery-code', parts: [] })).status,
      303,
    );
    const { savedCode } = await (await parent.request('recovery-codes', {})).json();
    assert.ok(savedCode.length >= 22);
    const unknown = await browser().request('recovery/start', { email: 'absent@example.invalid' });
    const known = await r.request('recovery/start', { email: 'synthetic-a@example.invalid' });
    assert.equal(unknown.status, 202);
    assert.equal(known.status, 202);
    assert.deepEqual(await unknown.json(), await known.json());
    await deliverNextParentMail(d);
    const emailCode = idp.inbox.find((m) => m.kind === 'recovery').code;
    assert.equal(
      (await r.request('recovery/confirm', { emailCode, savedCode: 'incorrect' })).status,
      403,
    );
    assert.equal((await parent.request('me')).status, 200);
    assert.equal((await r.request('recovery/confirm', { emailCode, savedCode })).status, 200);
    assert.equal((await parent.request('me')).status, 401);
    assert.equal((await r.request('me')).status, 401);
    assert.equal((await r.ceremony()).status, 403);
    assert.equal((await r.request('recovery/enroll', {})).status, 202);
    assert.equal((await r.request('recovery/finish', {})).status, 403);
    const {
      rows: [op],
    } = await db.query('SELECT id,subject FROM kidbot.parent_factor_operation');
    assert.equal(op.subject, 'synthetic-parent-A');
    await fetch(idp.issuer + '/factors', {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams({ id: op.id }),
    });
    const cooling = await r.request('recovery/finish', {});
    assert.equal(cooling.status, 200);
    assert.equal((await cooling.json()).state, 'cooling');
    advance(86400000 - 1);
    assert.equal((await (await r.request('recovery/finish', {})).json()).state, 'cooling');
    advance(1);
    assert.equal((await (await r.request('recovery/finish', {})).json()).state, 'login_required');
    assert.equal((await r.request('me')).status, 401);
    const {
      rows: [after],
    } = await db.query('SELECT id,state,security_epoch FROM kidbot.parent_account');
    assert.equal(after.id, before.id);
    assert.equal(after.state, 'active');
    assert.ok(BigInt(after.security_epoch) > BigInt(before.security_epoch));
    assert.equal((await parent.request('me')).status, 401);
  });
});

test('contact and factor maintenance preserve identity, revoke old sessions and reject a stale login callback', async () => {
  await withIdentityApp(async ({ browser, d, db, idp, advance }) => {
    const owner = browser(),
      oldLogin = browser(),
      secondParent = browser();
    assert.equal((await owner.ceremony()).status, 303);
    const {
      rows: [original],
    } = await db.query('SELECT id FROM kidbot.parent_account');
    const next = 'new-contact@example.invalid';
    await owner.ceremony('A', { action: 'identity.email-change', parts: [next] });
    assert.equal(
      (await owner.request('email-change', { email: 'wrong@example.invalid' })).status,
      403,
    );
    assert.equal((await owner.request('email-change', { email: next })).status, 202);
    await deliverNextParentMail(d);
    const emailCode = idp.inbox.find((m) => m.kind === 'contact_verify' && m.to === next).code;
    const oldCookie = owner.cookies.get('__Host-kb-parent');
    const stale = await oldLogin.ceremony('A', null, async () => {
      advance(2);
      assert.equal((await owner.request('email-change/confirm', { emailCode })).status, 204);
    });
    assert.equal(stale.status, 403);
    assert.equal(
      (await owner.request('me', undefined, { cookie: '__Host-kb-parent=' + oldCookie })).status,
      401,
    );
    await deliverNextParentMail(d);
    assert.ok(
      idp.inbox.some((m) => m.kind === 'contact_changed' && m.to === 'synthetic-a@example.invalid'),
    );
    advance(2);
    assert.equal((await owner.ceremony()).status, 303);
    assert.equal(
      (await owner.ceremony('A', { action: 'identity.factor', parts: ['add'] })).status,
      303,
    );
    assert.equal((await owner.request('factors', { operation: 'add' })).status, 202);
    assert.equal((await owner.request('factors', { operation: 'add' })).status, 202);
    assert.equal((await owner.request('factors/confirm', {})).status, 403);
    const {
      rows: [op],
    } = await db.query('SELECT id FROM kidbot.parent_factor_operation');
    await fetch(idp.issuer + '/factors', {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams({ id: op.id }),
    });
    assert.equal((await owner.request('factors/confirm', {})).status, 204);
    // An independently signed subject with this email gets a separate empty account.
    idp.setNextClaims({ email: next });
    assert.equal((await secondParent.ceremony('B')).status, 303);
    const { rows: identity } = await db.query(
      'SELECT parent_id,subject FROM kidbot.parent_identity ORDER BY subject',
    );
    assert.equal(identity.length, 2);
    assert.equal(identity[0].parent_id, original.id);
    assert.notEqual(identity[1].parent_id, original.id);
  });
});

test('production configuration refuses a locally constructed synthetic identity provider', async () => {
  await withIdentityApp(async ({ d }) => {
    const before = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      assert.throws(() => createParentIdentityRouter(d), /managed identity/);
    } finally {
      if (before === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = before;
    }
  });
});

test('a newly verified original subject can finish a confirmed cooldown after losing the recovery cookie', async () => {
  await withIdentityApp(async ({ browser, db, d }) => {
    const original = browser();
    assert.equal((await original.ceremony()).status, 303);
    const {
      rows: [owner],
    } = await db.query('SELECT id,version,security_epoch FROM kidbot.parent_account');
    const past = d.now() - 3 * 86400000;
    const recoveryHandle = handle();
    const {
      rows: [attempt],
    } = await db.query(
      `INSERT INTO kidbot.recovery_attempt
      (parent_id,principal_hash,contact_challenge_hash,security_epoch,created_at_ms,contact_expires_at_ms,expires_at_ms)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [
        owner.id,
        createHash('sha256').update(recoveryHandle).digest(),
        randomBytes(32),
        owner.security_epoch,
        past,
        past + 600000,
        past + 900000,
      ],
    );
    await db.query("SELECT kidbot.restrict_parent($1,$2,'recovery_restricted')", [
      owner.id,
      owner.version,
    ]);
    await db.query("UPDATE kidbot.recovery_attempt SET state='restricted' WHERE id=$1", [
      attempt.id,
    ]);
    const oldBrowser = browser();
    oldBrowser.cookies.set('__Host-kb-recovery', recoveryHandle);
    assert.deepEqual(await (await oldBrowser.request('recovery/status')).json(), {
      state: 'needs_private_review',
    });
    const returning = browser();
    const restricted = await returning.ceremony();
    assert.equal(restricted.status, 403);
    assert.match(await restricted.text(), /private recovery review/i);
    assert.equal((await returning.request('me')).status, 401);
    // Previously confirmed replacement, elapsed cooling, restarted browser, no cached recovery principal.
    await db.query(
      "UPDATE kidbot.recovery_attempt SET state='cooling',cooling_until_ms=$2 WHERE id=$1",
      [attempt.id, past + DAY_MS],
    );
    assert.deepEqual(await (await oldBrowser.request('recovery/status')).json(), {
      state: 'sign_in_to_finish',
    });
    assert.equal((await returning.ceremony()).status, 303);
    assert.equal((await returning.request('me')).status, 200);
    const {
      rows: [account],
    } = await db.query('SELECT id,state,security_epoch FROM kidbot.parent_account');
    assert.equal(account.id, owner.id);
    assert.equal(account.state, 'active');
    assert.ok(BigInt(account.security_epoch) > BigInt(owner.security_epoch));
  });
});

const DAY_MS = 86400000;

test('queued parent communication cannot dispatch after account deletion is accepted', async () => {
  await withIdentityApp(async ({ browser, db, d, idp }) => {
    await browser().ceremony();
    const {
      rows: [owner],
    } = await db.query('SELECT id,version FROM kidbot.parent_account');
    await withControlTransaction(db, (client) =>
      enqueueParentMail(
        client,
        d,
        owner.id,
        {
          kind: 'consent_notice',
          to: 'synthetic-a@example.invalid',
          noticeId: 'synthetic-only',
          noticeText: 'Synthetic notice',
        },
        d.now() + 60000,
      ),
    );
    await db.query("SELECT kidbot.restrict_parent($1,$2,'deleting')", [owner.id, owner.version]);
    assert.equal(await deliverNextParentMail(d), false);
    assert.equal(idp.inbox.length, 0);
  });
});

test('a callback waiting on the authoritative account lock expires before session or proof issuance', async () => {
  for (const kind of ['login', 'step_up']) {
    await withIdentityApp(async ({ browser, db, advance }) => {
      const owner = browser();
      assert.equal((await owner.ceremony()).status, 303);
      const gate = await db.connect();
      const contender = kind === 'login' ? browser() : owner;
      const action = kind === 'login' ? null : { action: 'identity.recovery-code', parts: [] };
      let pending;
      try {
        let markReady;
        const ready = new Promise(resolve => { markReady = resolve; });
        pending = contender.ceremony('A', action, async () => {
          await gate.query('BEGIN');
          await gate.query('SELECT id FROM kidbot.parent_account FOR UPDATE');
          markReady();
        });
        await Promise.race([
          ready,
          pending.then(() => {
            throw new Error('callback never reached its lock barrier');
          }),
        ]);
        const deadline = performance.now() + 10000;
        while (true) {
          await gate.query('SELECT pg_stat_clear_snapshot()');
          const {
            rows: [wait],
          } = await gate.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
            WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()
              AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`);
          if (wait.waiting) break;
          assert.ok(
            performance.now() < deadline,
            'OIDC completion did not wait on the account lock',
          );
        }
        advance(300000);
        await gate.query('COMMIT');
        assert.equal((await pending).status, 401);
        assert.equal((await db.query('SELECT id FROM kidbot.action_proof')).rowCount, 0);
        assert.equal((await db.query('SELECT id FROM kidbot.parent_session')).rowCount, 1);
      } finally {
        await gate.query('ROLLBACK');
        gate.release();
        await pending;
      }
    });
  }
});
