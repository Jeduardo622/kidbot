import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { asyncRoute } from '../async-route.js';
import { ControlError } from './controlHttp.js';
import { withControlTransaction } from './controlStore.js';
import { actionCookie, digestHandle, parentCookie, readCookie, requireParent } from './parentIdentity.js';
import { createDevicePairing } from './deviceRoutesStore.js';
import { revokeDevice } from './deviceRoutesSessions.js';
import {
  deviceCookies,
  fiveMinutes,
  phrase,
  validSecret,
  type DeliveredCredentials,
  type PairingOptions,
} from './deviceRoutesSecurity.js';

const id = z.string().uuid();
const version = z.number().int().positive().safe();
const empty = z.object({}).strict();
const expected = z.object({ expectedVersion: version }).strict();
const cookieOptions = { httpOnly: true, secure: true, sameSite: 'strict', path: '/' } as const;
const peer = (req: Request) => req.socket.remoteAddress ?? '';
const cookie = (req: Request, name: string) => readCookie(req, name) ?? '';
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ControlError(400, 'invalid_request');
  return result.data;
}
const key = (req: Request) => parse(id, req.get('idempotency-key'));
function clearPairing(res: Response) {
  for (const name of [deviceCookies.bootstrap, deviceCookies.start, deviceCookies.confirm])
    res.clearCookie(name, cookieOptions);
}
function issuedCookies(res: Response, value: DeliveredCredentials, now: number) {
  res.cookie(deviceCookies.device, value.device, {
    ...cookieOptions,
    maxAge: Math.max(0, value.grantExpiresAtMs - now),
  });
  res.cookie(deviceCookies.session, value.session, {
    ...cookieOptions,
    maxAge: Math.max(0, value.expiresAtMs - now),
  });
}

/** Mounted on the first-party play BFF after its exact Host/Origin and
 * JSON/CSRF guard. Each handler independently validates the presented principal.
 */
export function createDeviceRouter(options: PairingOptions) {
  const router = Router();
  const store = createDevicePairing(options);
  router.post(
    '/activation/start-challenge',
    asyncRoute(async (req, res) => {
      parse(empty, req.body);
      if (cookie(req, deviceCookies.device)) throw new ControlError(409, 'device_signout_required');
      const value = await store.startChallenge(readCookie(req, deviceCookies.bootstrap), peer(req));
      res.cookie(deviceCookies.bootstrap, value.bootstrap, { ...cookieOptions, maxAge: fiveMinutes });
      res.cookie(deviceCookies.start, value.challenge, { ...cookieOptions, maxAge: fiveMinutes });
      res.sendStatus(204);
    }),
  );
  router.post(
    '/activations',
    asyncRoute(async (req, res) => {
      const { platform } = parse(
        z.object({ platform: z.enum(['computer', 'tablet', 'phone', 'other']) }).strict(),
        req.body,
      );
      if (cookie(req, deviceCookies.device)) throw new ControlError(409, 'device_signout_required');
      const result = await store.start(
        cookie(req, deviceCookies.bootstrap),
        cookie(req, deviceCookies.start),
        platform,
      );
      res.clearCookie(deviceCookies.start, cookieOptions);
      res.cookie(deviceCookies.bootstrap, cookie(req, deviceCookies.bootstrap), {
        ...cookieOptions,
        maxAge: fiveMinutes,
      });
      res.status(201).json(result);
    }),
  );
  router.post(
    '/activation/status',
    asyncRoute(async (req, res) => {
      parse(empty, req.body);
      try {
        const result = await store.status(cookie(req, deviceCookies.bootstrap));
        if ('confirmation' in result) {
          res.cookie(deviceCookies.confirm, result.confirmation, {
            ...cookieOptions,
            maxAge: Math.max(0, result.expiresAtMs - options.now()),
          });
          const { confirmation: _, ...display } = result;
          res.json(display);
        } else res.json(result);
      } catch (error) {
        if (
          error instanceof ControlError &&
          'retryAfterSeconds' in error &&
          typeof error.retryAfterSeconds === 'number'
        ) {
          res.setHeader('Retry-After', String(error.retryAfterSeconds));
        }
        throw error;
      }
    }),
  );
  router.post(
    '/activation/confirm',
    asyncRoute(async (req, res) => {
      const body = parse(expected, req.body);
      const result = await store.confirm(
        cookie(req, deviceCookies.bootstrap),
        cookie(req, deviceCookies.confirm),
        body.expectedVersion,
        key(req),
      );
      clearPairing(res);
      issuedCookies(res, result, options.now());
      res.sendStatus(204);
    }),
  );
  router.post(
    '/activation/cancel',
    asyncRoute(async (req, res) => {
      parse(empty, req.body);
      await store.cancel(cookie(req, deviceCookies.bootstrap));
      clearPairing(res);
      res.sendStatus(204);
    }),
  );
  router.get(
    '/play/session',
    asyncRoute(async (req, res) => {
      res.json(await store.session(cookie(req, deviceCookies.device), cookie(req, deviceCookies.session)));
    }),
  );
  router.get(
    '/play/renewal',
    asyncRoute(async (req, res) => {
      res.json(await store.renewalVersion(cookie(req, deviceCookies.device)));
    }),
  );
  router.post(
    '/play/resume',
    asyncRoute(async (req, res) => {
      parse(empty, req.body);
      res.json(
        await store.session(cookie(req, deviceCookies.device), cookie(req, deviceCookies.session), true),
      );
    }),
  );
  router.post(
    '/play/session/renew',
    asyncRoute(async (req, res) => {
      const body = parse(expected, req.body);
      const value = await store.renew(cookie(req, deviceCookies.device), body.expectedVersion, key(req));
      issuedCookies(res, value, options.now());
      res.json({ version: value.version, expiresAtMs: value.expiresAtMs });
    }),
  );
  router.post(
    '/play/logout',
    asyncRoute(async (req, res) => {
      parse(empty, req.body);
      await store.logout(cookie(req, deviceCookies.device));
      clearPairing(res);
      res.clearCookie(deviceCookies.device, cookieOptions);
      res.clearCookie(deviceCookies.session, cookieOptions);
      res.sendStatus(204);
    }),
  );
  return router;
}

export function createParentDeviceRouter(options: PairingOptions) {
  const router = Router();
  const store = createDevicePairing(options);
  router.post(
    '/parent/activation-reviews',
    asyncRoute(async (req, res) => {
      const data = parse(z.object({ code: z.string().min(1).max(32) }).strict(), req.body);
      // Domain denials commit the lookup charge; infrastructure exceptions roll back.
      const result = await withControlTransaction(options.pool, async (client) => {
        const parent = await requireParent(client, req, options.now);
        try {
          return await store.review(client, parent, data.code, peer(req));
        } catch (error) {
          if (error instanceof ControlError) return error;
          throw error;
        }
      });
      if (result instanceof ControlError) throw result;
      res.status(201).json(result);
    }),
  );
  router.post(
    '/parent/activation-reviews/:id/approve',
    asyncRoute(async (req, res) => {
      const data = parse(z.object({ childId: id, expectedVersion: version }).strict(), req.body);
      const reviewId = parse(id, req.params.id);
      const requestKey = key(req);
      const result = await withControlTransaction(options.pool, async (client) => {
        // A lost approval response may leave the browser with the just-revoked
        // parent cookie. Exact request re-delivery returns only its prior status.
        const handle = cookie(req, parentCookie);
        if (!validSecret(handle)) throw new ControlError(401, 'authentication_required');
        const tokenHash = digestHandle(handle);
        // Serialize simultaneous submissions before checking for a committed
        // receipt. Only a session associated with the review can take this lock.
        await client.query(
          `SELECT p.id FROM kidbot.parent_account p
          JOIN kidbot.parent_session s ON s.parent_id=p.id
          JOIN kidbot.activation_review v ON v.parent_id=p.id AND v.parent_session_id=s.id
          WHERE v.id=$1 AND s.token_hash=$2 FOR UPDATE OF p`,
          [reviewId, tokenHash],
        );
        const prior = await client.query(
          `SELECT a.phrase_color,a.phrase_animal FROM kidbot.pairing_approval_result r JOIN kidbot.activation_review v ON v.id=r.review_id
         JOIN kidbot.parent_session s ON s.id=v.parent_session_id AND s.parent_id=r.parent_id
         JOIN kidbot.activation a ON a.id=v.activation_id AND a.review_id=v.id
         WHERE r.review_id=$1 AND r.request_key=$2 AND r.child_id=$3 AND v.activation_version=$4
           AND s.token_hash=$5 AND s.revoked_at_ms=a.approved_at_ms
           AND a.state IN ('awaiting_confirmation','consumed') AND a.approved_at_ms <= $6 AND $6 < a.approved_at_ms+30000`,
          [reviewId, requestKey, data.childId, data.expectedVersion, tokenHash, options.now()],
        );
        if (prior.rowCount)
          return {
            state: 'awaiting_confirmation',
            phrase: phrase(prior.rows[0].phrase_color, prior.rows[0].phrase_animal),
          };
        return store.approve(client, req, reviewId, data.expectedVersion, data.childId, requestKey);
      });
      res.clearCookie(parentCookie, cookieOptions);
      res.clearCookie(actionCookie, cookieOptions);
      res.status(202).json(result);
    }),
  );
  router.get(
    '/parent/devices',
    asyncRoute(async (req, res) => {
      const devices = await withControlTransaction(options.pool, async (client) => {
        const parent = await requireParent(client, req, options.now);
        const result = await client.query(
          `SELECT g.id,g.child_id AS "childId",a.platform,
        d.effective_state AS state,
        g.issued_at_ms AS "activatedAtMs",g.last_foreground_at_ms AS "lastForegroundAtMs",g.version
        FROM kidbot.device_states($1,$2) d JOIN kidbot.device_grant g ON g.id=d.id
        JOIN kidbot.activation a ON a.id=g.activation_id ORDER BY g.issued_at_ms DESC,g.id`,
          [parent.parentId, options.now()],
        );
        return result.rows.map((row) => ({
          ...row,
          version: Number(row.version),
          activatedAtMs: Number(row.activatedAtMs),
          lastForegroundAtMs: Number(row.lastForegroundAtMs),
        }));
      });
      res.json({ devices });
    }),
  );
  router.post(
    '/parent/devices/:id/revoke',
    asyncRoute(async (req, res) => {
      const body = parse(expected, req.body);
      const grantId = parse(id, req.params.id);
      await withControlTransaction(options.pool, async (client) => {
        const parent = await requireParent(client, req, options.now);
        const {
          rows: [grant],
        } = await client.query(
          'SELECT state,version FROM kidbot.device_grant WHERE parent_id=$1 AND id=$2 FOR UPDATE',
          [parent.parentId, grantId],
        );
        if (!grant) throw new ControlError(404, 'resource_unavailable');
        if (grant.state === 'revoked') return;
        if (Number(grant.version) !== body.expectedVersion) throw new ControlError(409, 'version_conflict');
        await revokeDevice(client, parent.parentId, grantId, options.now(), 'parent');
      });
      res.sendStatus(204);
    }),
  );
  const revokeScope = async (req: Request, res: Response) => {
    const body = parse(expected, req.body);
    const childId = req.params.id ? parse(id, req.params.id) : null;
    await withControlTransaction(options.pool, async (client) => {
      const parent = await requireParent(client, req, options.now);
      if (childId) {
        const {
          rows: [child],
        } = await client.query(
          'SELECT version FROM kidbot.child_profile WHERE parent_id=$1 AND id=$2 FOR UPDATE',
          [parent.parentId, childId],
        );
        if (!child) throw new ControlError(404, 'resource_unavailable');
        if (Number(child.version) !== body.expectedVersion) throw new ControlError(409, 'version_conflict');
      } else if (parent.version !== body.expectedVersion) throw new ControlError(409, 'version_conflict');
      const all = await client.query<{ id: string }>(
        "SELECT id FROM kidbot.device_grant WHERE parent_id=$1 AND ($2::uuid IS NULL OR child_id=$2) AND state='active' ORDER BY id",
        [parent.parentId, childId],
      );
      for (const grant of all.rows)
        await revokeDevice(client, parent.parentId, grant.id, options.now(), 'parent');
      await client.query(
        `UPDATE kidbot.activation SET state='cancelled',version=version+1,
        bootstrap_digest=NULL,code_digest=NULL,confirmation_digest=NULL
        WHERE parent_id=$1 AND ($2::uuid IS NULL OR child_id=$2) AND state='awaiting_confirmation'`,
        [parent.parentId, childId],
      );
    });
    res.sendStatus(204);
  };
  router.post('/parent/children/:id/revoke-devices', asyncRoute(revokeScope));
  router.post('/parent/revoke-devices', asyncRoute(revokeScope));
  return router;
}
