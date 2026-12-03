import { randomBytes } from 'node:crypto';
import express, { Router, type ErrorRequestHandler, type Request, type Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { asyncRoute } from '../async-route.js';
import { ControlError } from './controlHttp.js';
import { entryCookie, grantParentEntry } from './parentEntry.js';
import { withControlTransaction } from './controlStore.js';
import {
  actionCookie,
  actionDigest,
  consumeParentAction,
  digestHandle,
  loginCookie,
  parentCookie,
  readCookie,
  requireParent,
  type ActionPart,
  type ParentContext,
} from './parentIdentity.js';
import {
  isDiscoveredParentProvider,
  type LoginChallenge,
  type VerifiedParentIdentity,
} from './parentIdentityOidc.js';
import {
  blindIndex,
  opaqueHandle,
  openIdentity,
  sealIdentity,
  validateIdentityKeys,
} from './parentIdentitySecrets.js';
import {
  authBudget,
  contactIndex,
  finishConfirmedRecovery,
  type ParentIdentityDependencies,
} from './parentIdentityServices.js';
import { registerParentRecoveryRoutes } from './parentIdentityRecovery.js';

export const parentCookieOptions = {
  secure: true,
  httpOnly: true,
  sameSite: 'strict',
  path: '/',
} as const;
const callbackCookieOptions = { ...parentCookieOptions, sameSite: 'none' } as const;
const LOGIN_LIFETIME = 5 * 60000;

export function parentBody<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ControlError(400, 'invalid_request');
  return result.data;
}

/** Rotate the browser handle on fresh login. Caller owns the account lock. */
export async function issueParentSession(
  client: PoolClient,
  parentId: string,
  shared: boolean,
  now: number,
): Promise<string> {
  const handle = opaqueHandle();
  const { rowCount } = await client.query(
    `INSERT INTO kidbot.parent_session
    (parent_id,token_hash,security_epoch,authenticated_at_ms,idle_expires_at_ms,expires_at_ms,shared_device)
    SELECT id,$2,security_epoch,$3,$4,$5,$6 FROM kidbot.parent_account WHERE id=$1 AND state='active'`,
    [parentId, digestHandle(handle), now, now + (shared ? 5 : 30) * 60000, now + 12 * 3600000, shared],
  );
  if (rowCount !== 1) throw new ControlError(401, 'authentication_required');
  return handle;
}

async function resolveIdentity(
  client: PoolClient,
  d: ParentIdentityDependencies,
  identity: VerifiedParentIdentity,
  now: number,
  started: number,
) {
  const { issuer, subject, verifiedEmail } = identity;
  // Serialize concurrent first signups for a subject; addresses are never used as a join key.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    JSON.stringify([issuer, subject]),
  ]);
  const {
    rows: [existing],
  } = await client.query(
    `SELECT p.id,p.state,p.auth_not_before_ms FROM kidbot.parent_identity i
    JOIN kidbot.parent_account p ON p.id=i.parent_id WHERE i.issuer=$1 AND i.subject=$2 FOR UPDATE OF p`,
    [issuer, subject],
  );
  if (existing) {
    if (existing.state === 'recovery_restricted') {
      // A browser restart can lose the recovery cookie. Only verified replacement evidence for this
      // original issuer/subject, an elapsed cooldown, and a new interactive login can resume access.
      if (await finishConfirmedRecovery(client, existing.id, started, d.now())) return existing.id as string;
      throw new ControlError(403, 'recovery_review_required');
    }
    if (existing.state !== 'active' || started <= Number(existing.auth_not_before_ms))
      throw new ControlError(403, 'access_revoked');
    return existing.id as string;
  }
  const closed = await client.query(
    `SELECT 1 FROM kidbot.closed_identity
    WHERE binding_hash=sha256(convert_to(jsonb_build_array($1::text,$2::text)::text,'UTF8'))`,
    [issuer, subject],
  );
  if (closed.rowCount) throw new ControlError(403, 'access_revoked');
  const sealed = await sealIdentity(d.identityKeys, 'verified-contact', verifiedEmail);
  const {
    rows: [p],
  } = await client.query(
    `INSERT INTO kidbot.parent_account
    (state,notice_contact_ciphertext,contact_index,contact_verified_at_ms,jurisdiction,created_at_ms)
    VALUES('active',$1,$2,$3,$4,$3) RETURNING id`,
    [Buffer.from(sealed), contactIndex(d, verifiedEmail), now, d.jurisdiction],
  );
  await client.query(
    'INSERT INTO kidbot.parent_identity(issuer,subject,parent_id,linked_at_ms) VALUES($1,$2,$3,$4)',
    [issuer, subject, p.id, now],
  );
  return p.id as string;
}

export function createParentIdentityRouter(
  d: ParentIdentityDependencies,
  authorizeProfileIntent?: (
    client: PoolClient,
    parentId: string,
    action: string,
    parts: readonly ActionPart[],
  ) => Promise<void>,
) {
  validateIdentityKeys(d.identityKeys);
  if (process.env.NODE_ENV === 'production' && !isDiscoveredParentProvider(d.oidc))
    throw new Error('Reviewed managed identity configuration required');
  const router = Router();
  const callback = new URL('/api/v1/parent/callback', d.parentOrigin).href;
  const loginBody = z.object({ sharedDevice: z.boolean() }).strict();
  const stepBody = z
    .object({
      action: z.string().regex(/^[a-z][a-z0-9._-]{1,80}$/),
      parts: z.array(z.union([z.string().max(512), z.number().safe().int(), z.boolean(), z.null()])).max(32),
    })
    .strict();
  const id = z.string().uuid();
  const version = z.number().safe().int().positive();
  const purpose = z.enum(['core_play', 'metadata_history', 'microphone_input', 'speech_playback']);
  const age = z.enum(['4-6', '7-9', '10-12']);
  const preset = z.enum(['blue_fox', 'green_turtle', 'gold_owl']);
  const scope = z.enum(['account', 'child']);
  const consentChoices = (choices: unknown[]) =>
    choices.includes('core_play') &&
    choices.length <= 4 &&
    choices.join(',') === [...new Set(choices)].sort().join(',');
  const intents: Readonly<Record<string, z.ZodTypeAny>> = {
    'identity.recovery-code': z.tuple([]),
    'identity.email-change': z.tuple([z.string().email().max(254)]),
    'identity.factor': z.tuple([z.enum(['add', 'remove'])]),
    'device.activate': z.tuple([id, version, id]),
    'privacy.delete': z.tuple([scope, id.nullable(), version]),
    'privacy.export': z.tuple([scope, id.nullable()]),
    'consent.start': z
      .tuple([id, z.string().regex(/^[a-f0-9]{64}$/), z.literal(true)])
      .rest(purpose)
      .refine((v) => consentChoices(v.slice(3))),
    'profile.create': z
      .tuple([id, age, preset, z.literal(true)])
      .rest(purpose)
      .refine((v) => consentChoices(v.slice(4))),
    'profile.update': z.tuple([id, version, age, preset]),
    'profile.enable': z.tuple([id, purpose, id, version]),
  };
  async function begin(req: Request, res: Response, step: boolean) {
    const payload = step ? parentBody(stepBody, req.body) : null;
    if (
      payload &&
      (!Object.hasOwn(intents, payload.action) || !intents[payload.action]!.safeParse(payload.parts).success)
    )
      throw new ControlError(400, 'invalid_request');
    const shared = step ? false : parentBody(loginBody, req.body).sharedDevice;
    const secret = opaqueHandle();
    const { challenge, authorizationUrl } = await d.oidc.begin(callback);
    const sealed = await sealIdentity(d.identityKeys, 'oidc-request', challenge);
    await withControlTransaction(d.pool, async (client) => {
      if (!(await authBudget(client, d, 'oidc-network', req.socket.remoteAddress ?? 'local', 60, 60000)))
        throw new ControlError(429, 'rate_limited');
      const now = d.now();
      await client.query('DELETE FROM kidbot.parent_login WHERE expires_at_ms <= $1', [now]);
      let parent: ParentContext | null = null;
      if (step) {
        parent = await requireParent(client, req, d.now);
        if (payload?.action.startsWith('profile.')) {
          if (!authorizeProfileIntent) throw new ControlError(503, 'policy_unavailable');
          await authorizeProfileIntent(client, parent.parentId, payload.action, payload.parts);
        }
      } else {
        const previous = readCookie(req, parentCookie);
        if (previous)
          await client.query(
            `UPDATE kidbot.parent_session SET revoked_at_ms=$2
          WHERE token_hash=$1 AND revoked_at_ms IS NULL`,
            [digestHandle(previous), now],
          );
      }
      await client.query(
        `INSERT INTO kidbot.parent_login
        (browser_hash,state_hash,challenge_ciphertext,kind,shared_device,parent_id,parent_session_id,
         action,payload_digest,created_at_ms,expires_at_ms,intent_ciphertext,session_handle_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          digestHandle(secret),
          digestHandle(challenge.state),
          sealed,
          step ? 'step_up' : 'login',
          parent?.sharedDevice ?? shared,
          parent?.parentId ?? null,
          parent?.sessionId ?? null,
          payload?.action ?? null,
          payload ? actionDigest(payload.action, payload.parts) : null,
          now,
          now + LOGIN_LIFETIME,
          payload ? await sealIdentity(d.identityKeys, 'parent-action', payload) : null,
          step ? digestHandle(readCookie(req, parentCookie)!) : null,
        ],
      );
    });
    if (!step) res.clearCookie(parentCookie, parentCookieOptions);
    res
      .cookie(loginCookie, secret, { ...callbackCookieOptions, maxAge: LOGIN_LIFETIME })
      .json({ authorizationUrl });
  }
  router.post(
    '/parent/login',
    asyncRoute((req, res) => begin(req, res, false)),
  );
  router.post(
    '/parent/step-up',
    asyncRoute((req, res) => begin(req, res, true)),
  );
  router.post(
    '/parent/callback',
    express.text({ type: 'application/x-www-form-urlencoded', limit: '8kb' }),
    asyncRoute(async (req, res) => {
      if (
        req.get('origin') !== d.oidc.authorizationOrigin ||
        req.originalUrl.includes('?') ||
        !req.is('application/x-www-form-urlencoded') ||
        typeof req.body !== 'string'
      )
        throw new ControlError(400, 'invalid_request');
      const form = new URLSearchParams(req.body);
      const allowed = new Set(['code', 'state', 'iss', 'session_state']);
      if (
        [...form.keys()].some((key) => !allowed.has(key) || form.getAll(key).length !== 1) ||
        !form.get('code') ||
        !form.get('state')
      )
        throw new ControlError(400, 'invalid_request');
      const browser = readCookie(req, loginCookie);
      if (!browser || !/^[\w-]{43}$/.test(browser)) throw new ControlError(401, 'authentication_required');
      const {
        rows: [flow],
      } = await d.pool.query(
        `DELETE FROM kidbot.parent_login WHERE browser_hash=$1 AND state_hash=$2
      AND created_at_ms <= $3 AND expires_at_ms > $3 RETURNING *`,
        [digestHandle(browser), digestHandle(form.get('state')!), d.now()],
      );
      res.clearCookie(loginCookie, callbackCookieOptions);
      if (!flow) throw new ControlError(401, 'authentication_required');
      const identity = await d.oidc.complete(
        callback,
        form,
        await openIdentity<LoginChallenge>(d.identityKeys, 'oidc-request', flow.challenge_ciphertext),
        Number(flow.created_at_ms),
        d.now(),
      );
      const cookie = await withControlTransaction(d.pool, async (client) => {
        const now = d.now();
        if (now >= Number(flow.expires_at_ms)) throw new ControlError(401, 'session_expired');
        if (flow.kind === 'login') {
          const parent = await resolveIdentity(client, d, identity, now, Number(flow.created_at_ms));
          const issuedAt = d.now();
          if (
            issuedAt >= Number(flow.expires_at_ms) ||
            issuedAt - identity.authenticatedAtMs > LOGIN_LIFETIME
          )
            throw new ControlError(401, 'session_expired');
          const handle = await issueParentSession(client, parent, flow.shared_device, issuedAt);
          const {
            rows: [s],
          } = await client.query(
            'SELECT id FROM kidbot.parent_session WHERE parent_id=$1 AND token_hash=$2',
            [parent, digestHandle(handle)],
          );
          return {
            parent: handle,
            proof: null,
            entry: await grantParentEntry(client, parent, s.id, issuedAt),
          };
        }
        const {
          rows: [session],
        } = await client.query(
          `SELECT s.id,s.expires_at_ms,s.idle_expires_at_ms FROM kidbot.parent_account p
        JOIN kidbot.parent_identity i ON i.parent_id=p.id JOIN kidbot.parent_session s ON s.parent_id=p.id
        WHERE i.issuer=$1 AND i.subject=$2 AND p.id=$3 AND p.state='active' AND s.id=$4
          AND s.revoked_at_ms IS NULL AND s.security_epoch=p.security_epoch AND s.authenticated_at_ms <= $5 AND s.token_hash=$6
          AND $5 < least(s.idle_expires_at_ms,s.expires_at_ms) FOR UPDATE OF p,s`,
          [
            identity.issuer,
            identity.subject,
            flow.parent_id,
            flow.parent_session_id,
            now,
            flow.session_handle_hash,
          ],
        );
        if (!session) throw new ControlError(403, 'reauthentication_required');
        const verifiedAt = d.now();
        if (
          verifiedAt >=
            Math.min(
              Number(flow.expires_at_ms),
              Number(session.expires_at_ms),
              Number(session.idle_expires_at_ms),
            ) ||
          verifiedAt - identity.authenticatedAtMs > LOGIN_LIFETIME
        )
          throw new ControlError(401, 'session_expired');
        const {
          rows: [proof],
        } = await client.query(
          `INSERT INTO kidbot.action_proof
        (parent_id,parent_session_id,action,payload_digest,verified_at_ms,expires_at_ms)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
          [flow.parent_id, session.id, flow.action, flow.payload_digest, verifiedAt, verifiedAt + 120000],
        );
        await client.query('INSERT INTO kidbot.parent_action_intent(proof_id,ciphertext) VALUES($1,$2)', [
          proof.id,
          flow.intent_ciphertext,
        ]);
        const rotated = opaqueHandle();
        await client.query('UPDATE kidbot.parent_session SET token_hash=$2 WHERE id=$1', [
          session.id,
          digestHandle(rotated),
        ]);
        return {
          parent: rotated,
          proof: proof.id as string,
          entry: await grantParentEntry(client, flow.parent_id, session.id, verifiedAt),
        };
      });
      res.cookie(parentCookie, cookie.parent, parentCookieOptions);
      res.cookie(entryCookie, cookie.entry, { ...parentCookieOptions, maxAge: 120000 });
      if (cookie.proof) res.cookie(actionCookie, cookie.proof, { ...parentCookieOptions, maxAge: 120000 });
      else res.clearCookie(actionCookie, parentCookieOptions);
      res.redirect(303, new URL('/parent', d.parentOrigin).href);
    }),
  );
  router.get(
    '/parent/me',
    asyncRoute(async (req, res) => {
      const p = await withControlTransaction(d.pool, (client) => requireParent(client, req, d.now));
      res.json({
        authenticated: true,
        sharedDevice: p.sharedDevice,
        version: p.version,
        remainingMs: Math.max(0, p.expiresAtMs - d.now()),
      });
    }),
  );
  router.get(
    '/parent/action',
    asyncRoute(async (req, res) => {
      const intent = await withControlTransaction(d.pool, async (client) => {
        const p = await requireParent(client, req, d.now);
        const proof = readCookie(req, actionCookie);
        if (!proof || !z.string().uuid().safeParse(proof).success) return null;
        const {
          rows: [row],
        } = await client.query(
          `SELECT i.ciphertext FROM kidbot.action_proof a
        JOIN kidbot.parent_action_intent i ON i.proof_id=a.id WHERE a.id=$1 AND a.parent_id=$2 AND a.parent_session_id=$3
          AND a.consumed_at_ms IS NULL AND a.verified_at_ms <= $4 AND a.expires_at_ms > $4`,
          [proof, p.parentId, p.sessionId, d.now()],
        );
        return row ? openIdentity(d.identityKeys, 'parent-action', row.ciphertext) : null;
      });
      res.json(intent);
    }),
  );
  router.post(
    '/parent/logout',
    asyncRoute(async (req, res) => {
      const token = readCookie(req, parentCookie);
      if (token)
        await d.pool.query(
          `UPDATE kidbot.parent_session SET revoked_at_ms=$2 WHERE token_hash=$1 AND revoked_at_ms IS NULL`,
          [digestHandle(token), d.now()],
        );
      res
        .clearCookie(parentCookie, parentCookieOptions)
        .clearCookie(loginCookie, callbackCookieOptions)
        .clearCookie(actionCookie, parentCookieOptions)
        .status(204)
        .end();
    }),
  );
  router.post(
    '/parent/recovery-codes',
    asyncRoute(async (req, res) => {
      parentBody(z.object({}).strict(), req.body);
      const code = randomBytes(24).toString('base64url');
      await withControlTransaction(d.pool, async (client) => {
        const p = await requireParent(client, req, d.now);
        await consumeParentAction(client, req, p, 'identity.recovery-code', [], d.now);
        await client.query(
          'UPDATE kidbot.recovery_code SET consumed_at_ms=$2 WHERE parent_id=$1 AND consumed_at_ms IS NULL',
          [p.parentId, d.now()],
        );
        await client.query(
          'INSERT INTO kidbot.recovery_code(parent_id,code_hash,issued_at_ms) VALUES($1,$2,$3)',
          [p.parentId, blindIndex(d.identityKeys, 'saved-recovery', code), d.now()],
        );
      });
      res.json({ savedCode: code });
    }),
  );
  registerParentRecoveryRoutes(router, d);
  const callbackError: ErrorRequestHandler = (error, req, res, next) => {
    if (req.path !== '/parent/callback' || !(error instanceof ControlError)) {
      next(error);
      return;
    }
    const instructions =
      error.code === 'recovery_review_required'
        ? 'Access is restricted. Return to account recovery to finish a verified replacement. An expired replacement requires private recovery review.'
        : 'We could not verify this sign-in. Return to Kidbot and start a new sign-in.';
    res
      .status(error.status)
      .set('Cache-Control', 'no-store')
      .type('html')
      .send(
        '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Parent sign in</title>' +
          '<main><h1>Parent sign in</h1><p>' +
          instructions +
          '</p><a href="/parent">Return to parent sign in</a></main></html>',
      );
  };
  router.use(callbackError);
  return router;
}
