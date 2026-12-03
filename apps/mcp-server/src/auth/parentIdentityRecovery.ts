import { randomInt, timingSafeEqual } from 'node:crypto';
import type { Request, Router } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { asyncRoute } from '../async-route.js';
import { withControlTransaction } from './controlStore.js';
import { ControlError } from './controlHttp.js';
import {
  actionCookie,
  consumeParentAction,
  digestHandle,
  parentCookie,
  readCookie,
  recoveryCookie,
  requireParent,
} from './parentIdentity.js';
import { issueParentSession, parentBody, parentCookieOptions } from './parentIdentityRoutes.js';
import { blindIndex, opaqueHandle, openIdentity, sealIdentity } from './parentIdentitySecrets.js';
import {
  authBudget,
  contactIndex,
  enqueueParentMail,
  finishConfirmedRecovery,
  normalizedContact,
  type FactorRequest,
  type ParentIdentityDependencies,
} from './parentIdentityServices.js';

const DAY = 86400000;
const invalid = () => new ControlError(403, 'principal_not_allowed');
const email = z.string().trim().max(254).email();
const code = z.string().regex(/^\d{8}$/);
const empty = z.object({}).strict();
const emailCode = () => randomInt(100000000).toString().padStart(8, '0');
const establishedContact = (d: ParentIdentityDependencies, ciphertext: Buffer) =>
  openIdentity<string>(d.identityKeys, 'verified-contact', ciphertext.toString('utf8'));

async function recoveryContext(client: PoolClient, d: ParentIdentityDependencies, req: Request) {
  const handle = readCookie(req, recoveryCookie);
  if (!handle || !/^[\w-]{43}$/.test(handle)) return null;
  const hash = digestHandle(handle);
  const {
    rows: [parent],
  } = await client.query(
    `SELECT p.* FROM kidbot.parent_account p JOIN kidbot.recovery_attempt a
    ON a.parent_id=p.id WHERE a.principal_hash=$1 FOR UPDATE OF p`,
    [hash],
  );
  if (!parent) return null;
  const {
    rows: [a],
  } = await client.query(
    'SELECT * FROM kidbot.recovery_attempt WHERE principal_hash=$1 AND parent_id=$2 FOR UPDATE',
    [hash, parent.id],
  );
  if (!a) return null;
  const pending = a.state === 'pending';
  if (
    pending
      ? parent.state !== 'active' || parent.security_epoch !== a.security_epoch
      : parent.state !== 'recovery_restricted' ||
        BigInt(parent.security_epoch) !== BigInt(a.security_epoch) + 1n
  )
    return null;
  const now = d.now();
  if (
    now < Number(a.created_at_ms) ||
    (a.state === 'cooling'
      ? now >= Number(a.cooling_until_ms) + DAY
      : now >= Number(a.expires_at_ms))
  )
    return null;
  return { parent, attempt: a };
}

function managementUrl(d: ParentIdentityDependencies): string {
  if (!d.factors) throw new ControlError(503, 'verification_unavailable');
  const u = new URL(d.factors.managementUrl);
  if (u.username || u.password || u.search || u.hash || u.origin !== d.oidc.authorizationOrigin)
    throw new ControlError(503, 'verification_unavailable');
  return u.href;
}
function factorRequest(row: {
  id: string;
  issuer: string;
  subject: string;
  operation: FactorRequest['operation'];
}): FactorRequest {
  return {
    issuer: row.issuer,
    subject: row.subject,
    transactionId: row.id,
    operation: row.operation,
  };
}
async function factorContext(
  client: PoolClient,
  d: ParentIdentityDependencies,
  req: Request,
  recovery: boolean,
) {
  if (recovery) {
    const ctx = await recoveryContext(client, d, req);
    if (!ctx || ctx.attempt.state !== 'restricted') throw invalid();
    return {
      parentId: ctx.parent.id as string,
      sessionId: null,
      recoveryId: ctx.attempt.id as string,
      admin: null,
    };
  }
  const p = await requireParent(client, req, d.now);
  return { parentId: p.parentId, sessionId: p.sessionId, recoveryId: null, admin: p };
}

export function registerParentRecoveryRoutes(router: Router, d: ParentIdentityDependencies) {
  router.get(
    '/parent/recovery/status',
    asyncRoute(async (req, res) => {
      if (!readCookie(req, recoveryCookie)) {
        res.json({ state: 'none' });
        return;
      }
      const ctx = await withControlTransaction(d.pool, (client) => recoveryContext(client, d, req));
      if (ctx?.attempt.state === 'cooling')
        res.json({ state: 'cooling', until: Number(ctx.attempt.cooling_until_ms) });
      else if (ctx?.attempt.state === 'restricted') res.json({ state: 'restricted' });
      else {
        // Only a cookie which has already proved both continuity challenges can reveal an interrupted restriction.
        const {
          rows: [interrupted],
        } = await d.pool.query(
          `SELECT a.state FROM kidbot.recovery_attempt a JOIN kidbot.parent_account p
          ON p.id=a.parent_id WHERE a.principal_hash=$1
            AND ((a.state='restricted' AND a.expires_at_ms<=$2) OR (a.state='cooling' AND a.cooling_until_ms<=$2))
            AND p.state='recovery_restricted' AND p.security_epoch=a.security_epoch+1`,
          [digestHandle(readCookie(req, recoveryCookie)!), d.now()],
        );
        const state =
          interrupted?.state === 'cooling'
            ? 'sign_in_to_finish'
            : interrupted
              ? 'needs_private_review'
              : 'pending';
        res.json({ state });
      }
    }),
  );
  router.get(
    '/parent/manage/status',
    asyncRoute(async (req, res) => {
      const state = await withControlTransaction(d.pool, async (client) => {
        const p = await requireParent(client, req, d.now);
        const {
          rows: [row],
        } = await client.query(
          `SELECT
        EXISTS(SELECT 1 FROM kidbot.parent_contact_change c WHERE c.parent_id=$1 AND c.session_id=$2 AND c.expires_at_ms>$3
          AND c.failures<5) AS "pendingContact",
        EXISTS(SELECT 1 FROM kidbot.parent_factor_operation f WHERE f.parent_id=$1 AND f.session_id=$2 AND f.expires_at_ms>$3)
          AS "pendingFactor"`,
          [p.parentId, p.sessionId, d.now()],
        );
        return row;
      });
      res.json(state);
    }),
  );
  router.post(
    '/parent/recovery/start',
    asyncRoute(async (req, res) => {
      const input = parentBody(z.object({ email }).strict(), req.body);
      const principal = opaqueHandle(),
        challenge = emailCode(),
        index = contactIndex(d, input.email);
      await withControlTransaction(d.pool, async (client) => {
        const network = await authBudget(
          client,
          d,
          'recovery-network',
          req.socket.remoteAddress ?? 'local',
          20,
          600000,
        );
        const address = await authBudget(
          client,
          d,
          'recovery-contact',
          index.toString('hex'),
          3,
          600000,
        );
        if (!network || !address) return;
        const now = d.now();
        const result = await client.query(
          `SELECT id,security_epoch,notice_contact_ciphertext FROM kidbot.parent_account
        WHERE contact_index=$1 AND state='active' ORDER BY id LIMIT 2 FOR UPDATE`,
          [index],
        );
        if (result.rowCount !== 1) return;
        const parent = result.rows[0];
        await client.query(
          `UPDATE kidbot.recovery_attempt SET state='expired'
        WHERE parent_id=$1 AND state='pending' AND expires_at_ms <= $2`,
          [parent.id, now],
        );
        const prior = readCookie(req, recoveryCookie);
        if (prior)
          await client.query(
            `UPDATE kidbot.recovery_attempt SET state='expired'
        WHERE parent_id=$1 AND principal_hash=$2 AND state='pending'`,
            [parent.id, digestHandle(prior)],
          );
        const inserted = await client.query(
          `INSERT INTO kidbot.recovery_attempt
        (parent_id,principal_hash,contact_challenge_hash,security_epoch,created_at_ms,contact_expires_at_ms,expires_at_ms)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
          [
            parent.id,
            digestHandle(principal),
            blindIndex(d.identityKeys, 'recovery-challenge', principal + ':' + challenge),
            parent.security_epoch,
            now,
            now + 600000,
            now + 900000,
          ],
        );
        if (inserted.rowCount)
          await enqueueParentMail(
            client,
            d,
            parent.id,
            {
              to: await establishedContact(d, parent.notice_contact_ciphertext),
              kind: 'recovery',
              code: challenge,
            },
            now + 600000,
          );
      });
      // Identical shape and cookie lifetime even when no account exists, or the request was throttled.
      res
        .cookie(recoveryCookie, principal, { ...parentCookieOptions, maxAge: 2 * DAY })
        .status(202)
        .json({ state: 'requested' });
    }),
  );
  router.post(
    '/parent/recovery/confirm',
    asyncRoute(async (req, res) => {
      const input = parentBody(
        z.object({ savedCode: z.string().max(256), emailCode: code }).strict(),
        req.body,
      );
      const ok = await withControlTransaction(d.pool, async (client) => {
        const ctx = await recoveryContext(client, d, req);
        const now = d.now();
        if (
          !ctx ||
          ctx.attempt.state !== 'pending' ||
          now >= Number(ctx.attempt.contact_expires_at_ms)
        )
          return false;
        const principal = readCookie(req, recoveryCookie)!;
        const verified = timingSafeEqual(
          ctx.attempt.contact_challenge_hash,
          blindIndex(d.identityKeys, 'recovery-challenge', principal + ':' + input.emailCode),
        );
        const validCode = await client.query(
          'SELECT id FROM kidbot.recovery_code WHERE parent_id=$1 AND code_hash=$2 AND consumed_at_ms IS NULL FOR UPDATE',
          [ctx.parent.id, blindIndex(d.identityKeys, 'saved-recovery', input.savedCode)],
        );
        if (!verified || validCode.rowCount !== 1) {
          await client.query(
            `UPDATE kidbot.recovery_attempt SET failures=failures+1,
          state=CASE WHEN failures+1>=5 THEN 'rejected' ELSE state END WHERE id=$1`,
            [ctx.attempt.id],
          );
          return false; // Commit failure counters.
        }
        await client.query('UPDATE kidbot.recovery_code SET consumed_at_ms=$2 WHERE id=$1', [
          validCode.rows[0].id,
          now,
        ]);
        await client.query("SELECT kidbot.restrict_parent($1,$2,'recovery_restricted')", [
          ctx.parent.id,
          ctx.parent.version,
        ]);
        await client.query("UPDATE kidbot.recovery_attempt SET state='restricted' WHERE id=$1", [
          ctx.attempt.id,
        ]);
        await enqueueParentMail(
          client,
          d,
          ctx.parent.id,
          {
            to: await establishedContact(d, ctx.parent.notice_contact_ciphertext),
            kind: 'restricted',
          },
          now + DAY,
        );
        return true;
      });
      if (!ok) throw invalid();
      res
        .clearCookie(parentCookie, parentCookieOptions)
        .clearCookie(actionCookie, parentCookieOptions)
        .json({ state: 'restricted' });
    }),
  );

  router.post(
    '/parent/email-change',
    asyncRoute(async (req, res) => {
      const input = parentBody(z.object({ email }).strict(), req.body);
      const newEmail = normalizedContact(input.email),
        challenge = emailCode();
      await withControlTransaction(d.pool, async (client) => {
        const p = await requireParent(client, req, d.now);
        await consumeParentAction(client, req, p, 'identity.email-change', [newEmail], d.now);
        const {
          rows: [account],
        } = await client.query('SELECT * FROM kidbot.parent_account WHERE id=$1', [p.parentId]);
        const now = d.now();
        await client.query('DELETE FROM kidbot.parent_contact_change WHERE parent_id=$1', [
          p.parentId,
        ]);
        await client.query(
          `INSERT INTO kidbot.parent_contact_change(parent_id,session_id,epoch,new_index,new_ciphertext,
        challenge_hash,expires_at_ms) VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [
            p.parentId,
            p.sessionId,
            account.security_epoch,
            contactIndex(d, newEmail),
            Buffer.from(await sealIdentity(d.identityKeys, 'verified-contact', newEmail)),
            blindIndex(d.identityKeys, 'contact-change', p.sessionId + ':' + challenge),
            now + 600000,
          ],
        );
        await enqueueParentMail(
          client,
          d,
          p.parentId,
          { to: newEmail, kind: 'contact_verify', code: challenge },
          now + 600000,
        );
      });
      res.status(202).json({ state: 'pending' });
    }),
  );
  router.post(
    '/parent/email-change/confirm',
    asyncRoute(async (req, res) => {
      const input = parentBody(z.object({ emailCode: code }).strict(), req.body);
      const rotated = await withControlTransaction(d.pool, async (client) => {
        const p = await requireParent(client, req, d.now);
        const now = d.now();
        const {
          rows: [change],
        } = await client.query(
          `SELECT c.*,p.notice_contact_ciphertext FROM kidbot.parent_contact_change c
        JOIN kidbot.parent_account p ON p.id=c.parent_id WHERE c.parent_id=$1 AND c.session_id=$2 AND c.epoch=p.security_epoch
          AND NOT EXISTS(SELECT 1 FROM kidbot.recovery_attempt r WHERE r.parent_id=p.id
            AND r.state IN ('restricted','cooling') ) AND c.expires_at_ms>$3 AND c.failures<5 FOR UPDATE OF c`,
          [p.parentId, p.sessionId, now],
        );
        if (!change) return null;
        if (
          !timingSafeEqual(
            change.challenge_hash,
            blindIndex(d.identityKeys, 'contact-change', p.sessionId + ':' + input.emailCode),
          )
        ) {
          await client.query(
            'UPDATE kidbot.parent_contact_change SET failures=failures+1 WHERE id=$1',
            [change.id],
          );
          return null;
        }
        await client.query(
          `UPDATE kidbot.parent_account SET notice_contact_ciphertext=$2,contact_index=$3,
        contact_verified_at_ms=$4,auth_not_before_ms=$4,security_epoch=security_epoch+1 WHERE id=$1`,
          [p.parentId, change.new_ciphertext, change.new_index, now],
        );
        await client.query(
          "UPDATE kidbot.recovery_attempt SET state='rejected' WHERE parent_id=$1 AND state='pending'",
          [p.parentId],
        );
        await client.query('DELETE FROM kidbot.parent_contact_change WHERE id=$1', [change.id]);
        await enqueueParentMail(
          client,
          d,
          p.parentId,
          {
            to: await establishedContact(d, change.notice_contact_ciphertext),
            kind: 'contact_changed',
          },
          now + DAY,
        );
        return issueParentSession(client, p.parentId, p.sharedDevice, now);
      });
      if (!rotated) throw invalid();
      res.cookie(parentCookie, rotated, parentCookieOptions).status(204).end();
    }),
  );

  const beginFactor = (recovery: boolean) =>
    asyncRoute(async (req, res) => {
      const op = recovery
        ? (parentBody(empty, req.body), 'replace' as const)
        : parentBody(z.object({ operation: z.enum(['add', 'remove']) }).strict(), req.body)
            .operation;
      const url = managementUrl(d);
      const row = await withControlTransaction(d.pool, async (client) => {
        const ctx = await factorContext(client, d, req, recovery);
        const now = d.now();
        await client.query(
          'DELETE FROM kidbot.parent_factor_operation WHERE parent_id=$1 AND expires_at_ms <= $2',
          [ctx.parentId, now],
        );
        const {
          rows: [prior],
        } = await client.query(
          `SELECT o.* FROM kidbot.parent_factor_operation o
        JOIN kidbot.parent_account p ON p.id=o.parent_id AND p.security_epoch=o.security_epoch
        WHERE o.parent_id=$1 AND session_id IS NOT DISTINCT FROM $2 AND recovery_id IS NOT DISTINCT FROM $3
          AND operation=$4 AND o.expires_at_ms>$5`,
          [ctx.parentId, ctx.sessionId, ctx.recoveryId, op, now],
        );
        if (prior) return prior;
        if (ctx.admin)
          await consumeParentAction(client, req, ctx.admin, 'identity.factor', [op], d.now);
        const {
          rows: [row],
        } = await client.query(
          `INSERT INTO kidbot.parent_factor_operation
        (parent_id,issuer,subject,session_id,recovery_id,security_epoch,operation,created_at_ms,expires_at_ms)
        SELECT p.id,i.issuer,i.subject,$2,$3,p.security_epoch,$4,$5,$6 FROM kidbot.parent_account p
        JOIN kidbot.parent_identity i ON i.parent_id=p.id AND i.issuer=$7 WHERE p.id=$1
          AND (SELECT count(*) FROM kidbot.parent_identity x WHERE x.parent_id=p.id AND x.issuer=i.issuer)=1
        ON CONFLICT(parent_id) DO NOTHING RETURNING *`,
          [ctx.parentId, ctx.sessionId, ctx.recoveryId, op, now, now + 600000, d.oidc.issuer],
        );
        if (!row) throw new ControlError(409, 'version_conflict');
        return row;
      });
      await d.factors!.begin(factorRequest(row));
      res.status(202).json({ managementUrl: url });
    });
  router.post('/parent/factors', beginFactor(false));
  router.post('/parent/recovery/enroll', beginFactor(true));

  const finishFactor = (recovery: boolean) =>
    asyncRoute(async (req, res) => {
      parentBody(empty, req.body);
      // Finish an already confirmed cooldown without recontacting the provider or reviving old devices.
      if (recovery) {
        const status = await withControlTransaction(d.pool, async (client) => {
          const ctx = await recoveryContext(client, d, req);
          if (!ctx) throw invalid();
          if (ctx.attempt.state !== 'cooling') return null;
          const until = Number(ctx.attempt.cooling_until_ms),
            now = d.now();
          if (now < until) return { state: 'cooling', until };
          if (!(await finishConfirmedRecovery(client, ctx.parent.id, now, now))) throw invalid();
          return { state: 'login_required' };
        });
        if (status) {
          if (status.state === 'login_required')
            res.clearCookie(recoveryCookie, parentCookieOptions);
          res.json(status);
          return;
        }
      }
      managementUrl(d);
      const lookup = async (client: PoolClient) => {
        const ctx = await factorContext(client, d, req, recovery);
        const {
          rows: [op],
        } = await client.query(
          `SELECT o.*,p.notice_contact_ciphertext FROM kidbot.parent_factor_operation o
        JOIN kidbot.parent_account p ON p.id=o.parent_id AND p.security_epoch=o.security_epoch
        WHERE o.parent_id=$1 AND o.session_id IS NOT DISTINCT FROM $2 AND o.recovery_id IS NOT DISTINCT FROM $3
          AND o.expires_at_ms>$4 FOR UPDATE OF o`,
          [ctx.parentId, ctx.sessionId, ctx.recoveryId, d.now()],
        );
        if (!op) throw invalid();
        return { op, ctx };
      };
      const initial = await withControlTransaction(d.pool, lookup);
      const expected = factorRequest(initial.op);
      const evidence = await d.factors!.confirmed(expected);
      if (
        !evidence ||
        evidence.issuer !== expected.issuer ||
        evidence.subject !== expected.subject ||
        evidence.transactionId !== expected.transactionId ||
        evidence.operation !== expected.operation ||
        !Number.isSafeInteger(evidence.remainingStrongFactors) ||
        evidence.remainingStrongFactors < 1 ||
        !Number.isSafeInteger(evidence.verifiedAtMs) ||
        evidence.verifiedAtMs < Number(initial.op.created_at_ms) ||
        evidence.verifiedAtMs > d.now()
      )
        throw invalid();
      const result = await withControlTransaction(d.pool, async (client) => {
        const { ctx, op } = await lookup(client);
        if (op.id !== expected.transactionId) throw invalid();
        const now = d.now();
        await client.query('DELETE FROM kidbot.parent_factor_operation WHERE id=$1', [op.id]);
        await enqueueParentMail(
          client,
          d,
          ctx.parentId,
          { kind: 'factor_changed', to: await establishedContact(d, op.notice_contact_ciphertext) },
          now + DAY,
        );
        if (recovery) {
          await client.query(
            "UPDATE kidbot.recovery_attempt SET state='cooling',cooling_until_ms=$2 WHERE id=$1",
            [ctx.recoveryId, now + DAY],
          );
          return { until: now + DAY };
        }
        await client.query(
          'UPDATE kidbot.parent_account SET security_epoch=security_epoch+1,auth_not_before_ms=$2 WHERE id=$1',
          [ctx.parentId, now],
        );
        return {
          handle: await issueParentSession(client, ctx.parentId, ctx.admin!.sharedDevice, now),
        };
      });
      if (result.handle)
        res.cookie(parentCookie, result.handle, parentCookieOptions).status(204).end();
      else res.json({ state: 'cooling', until: result.until });
    });
  router.post('/parent/factors/confirm', finishFactor(false));
  router.post('/parent/recovery/finish', finishFactor(true));
}
