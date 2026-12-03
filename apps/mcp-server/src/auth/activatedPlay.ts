import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import express, { type Request } from 'express';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { once } from 'node:events';
import { asyncRoute } from '../async-route.js';
import { coloringOutlineSchema, scienceSimSchema, storyPanelsSchema, voiceInputSchema } from '../schema.js';
import {
  voiceSuccessSchema,
  storyPanelsSuccessSchema,
  coloringOutlineSuccessSchema,
  scienceSimSuccessSchema,
} from '../toolContracts.js';
import { withControlTransaction } from './controlStore.js';
import { ControlError } from './controlHttp.js';
import { requireServingPermission } from './restoreGate.js';
import { recordControlJob } from './controlWork.js';
import { requireDeviceScope, touchDeviceForeground } from './deviceRoutesSessions.js';
import type { PairingOptions } from './deviceRoutesSecurity.js';
import { authorizePlay, type PlayScope, type PlayTargets, type PlayStage } from './playAuthorization.js';
export { syntheticPlayTargets } from './playAuthorization.js';

const untrusted = { sessionId: true, profileId: true, ageBand: true, parentAccessToken: true } as const;
const jobBody = z.discriminatedUnion('activity', [
  z.object({ activity: z.literal('voice'), input: voiceInputSchema.omit(untrusted).strict() }).strict(),
  z.object({ activity: z.literal('story'), input: storyPanelsSchema.omit(untrusted).strict() }).strict(),
  z
    .object({ activity: z.literal('coloring'), input: coloringOutlineSchema.omit(untrusted).strict() })
    .strict(),
  z.object({ activity: z.literal('science'), input: scienceSimSchema.omit(untrusted).strict() }).strict(),
]);
const uuid = z.string().uuid();
const bad = () => new ControlError(400, 'invalid_request');
const unavailable = () => new ControlError(404, 'resource_unavailable');
const expired = () => new ControlError(403, 'access_revoked');
const hash = (text: string) => createHash('sha256').update(text).digest();
type JobInput = z.infer<typeof jobBody>;
type Ticket = {
  id: string;
  scope: PlayScope;
  activity: JobInput['activity'];
  input?: JobInput['input'];
  abort: AbortController;
};
export interface PlayRuntimeOptions {
  attestStoreReady: () => Promise<boolean>;
  pool: Pool;
  now: () => number;
  pairing: PairingOptions;
  agentOrigin: string;
  serviceToken: string;
  digestKey: Buffer;
  targets: PlayTargets;
  mode: 'synthetic' | 'openai';
}
export function requiredStages(
  activity: JobInput['activity'],
  mode: PlayRuntimeOptions['mode'],
): PlayStage[] {
  if (mode === 'synthetic') return activity === 'story' ? ['execute', 'asset'] : ['execute'];
  return activity === 'story'
    ? ['execute', 'moderate-text', 'generate-text', 'generate-image', 'moderate-image', 'asset']
    : activity === 'coloring'
      ? ['execute', 'moderate-text', 'generate-text', 'moderate-image']
      : ['execute', 'moderate-text', 'generate-text'];
}
function ticketFrom(req: Request) {
  const token = req.header('x-kidbot-job');
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw expired();
  return hash(token).toString('hex');
}
const resultMetadata = {
  source: true,
  providerFallback: true,
  fallbackReason: true,
  correlationId: true,
} as const;
const privatePanel = storyPanelsSuccessSchema.shape.panels.element.extend({
  imageUrl: z
    .string()
    .regex(/^\/api\/v1\/play\/assets\/[a-f0-9-]{36}$/)
    .nullable(),
});
const outputByActivity = {
  voice: voiceSuccessSchema.omit(resultMetadata),
  story: storyPanelsSuccessSchema.omit(resultMetadata).extend({ panels: z.array(privatePanel).max(8) }),
  coloring: coloringOutlineSuccessSchema.omit(resultMetadata),
  science: scienceSimSuccessSchema.omit(resultMetadata).extend({ topic: z.string().optional() }),
};
async function boundedResult(response: globalThis.Response, activity: JobInput['activity']) {
  const reader = response.body?.getReader();
  if (!response.ok || !reader) throw expired();
  let length = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      if (length > 262144) throw new Error('Invalid result size');
      chunks.push(next.value);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return z
      .union([
        outputByActivity[activity],
        z.object({ blocked: z.literal(true), message: z.string() }).strict(),
      ])
      .parse(value);
  } finally {
    await reader.cancel();
  }
}

export function createPlayRuntime(options: PlayRuntimeOptions) {
  const { pool, now, pairing, targets } = options;
  const url = new URL(options.agentOrigin);
  const synthetic = options.mode === 'synthetic';
  if (
    url.origin !== options.agentOrigin ||
    options.digestKey.length !== 32 ||
    options.serviceToken.length < 32 ||
    (synthetic
      ? process.env.RAILWAY_ENVIRONMENT_ID ||
        process.env.RAILWAY_SERVICE_ID ||
        process.env.NODE_ENV !== 'test' ||
        !['127.0.0.1', '[::1]'].includes(url.hostname) ||
        Object.values(targets).some((t) => t.processor !== 'synthetic')
      : url.protocol !== 'https:' || Object.values(targets).some((t) => t.processor === 'synthetic'))
  )
    throw new Error('Invalid activated play configuration');
  const serviceDigest = hash('Bearer ' + options.serviceToken);
  const instance = randomUUID();
  const pending = new Map<string, Ticket>();
  const tasks = new Set<Promise<void>>();
  const playRouter = express.Router(),
    internalRouter = express.Router();
  let closed = false;
  const transact = <T>(work: (c: PoolClient) => Promise<T>) => withControlTransaction(pool, work);
  const eligible = async (c: PoolClient, s: PlayScope, stage: PlayStage = 'execute') => {
    await requireServingPermission(options.attestStoreReady);
    return authorizePlay(c, s, targets, stage, now);
  };
  async function allStages(c: PoolClient, s: PlayScope, activity: JobInput['activity']) {
    const auth = await eligible(c, s);
    const approvals: Partial<Record<PlayStage, string>> = { execute: auth.approvalId };
    let validUntilMs = auth.validUntilMs;
    for (const stage of requiredStages(activity, options.mode).slice(1)) {
      const checked = await eligible(c, s, stage);
      approvals[stage] = checked.approvalId;
      validUntilMs = Math.min(validUntilMs, checked.validUntilMs);
    }
    const finalTime = now();
    if (finalTime >= validUntilMs) throw expired();
    return { ...auth, approvals, now: finalTime, validUntilMs };
  }
  async function ownedJob(c: PoolClient, s: PlayScope, id: string) {
    if (!uuid.safeParse(id).success) throw unavailable();
    await c.query('SELECT id FROM kidbot.parent_account WHERE id=$1 FOR UPDATE', [s.parentId]);
    const {
      rows: [j],
    } = await c.query(
      `SELECT j.*,x.history_epoch FROM kidbot.generation_job j
      JOIN kidbot.job_execution x ON x.job_id=j.id WHERE j.id=$1 AND j.parent_id=$2
      AND j.child_id=$3 AND j.grant_id=$4 FOR UPDATE OF j`,
      [id, s.parentId, s.childId, s.grantId],
    );
    if (!j) throw unavailable();
    const auth = await allStages(c, s, j.activity);
    const captured = await c.query(
      'SELECT stage,approval_id FROM kidbot.job_processor_scope WHERE job_id=$1',
      [id],
    );
    const ids = Object.fromEntries(captured.rows.map((row) => [row.stage, row.approval_id]));
    if (Object.entries(auth.approvals).some(([stage, id]) => ids[stage] !== id)) throw expired();
    if (
      j.notice_id !== auth.noticeId ||
      Number(j.account_epoch) !== auth.epochs.account ||
      Number(j.child_epoch) !== auth.epochs.child ||
      Number(j.grant_epoch) !== auth.epochs.device ||
      Number(j.core_consent_epoch) !== auth.epochs.coreConsent
    )
      throw expired();
    return { j, auth };
  }
  async function inFlight(c: PoolClient, t: Ticket, state: 'queued' | 'running') {
    const result = await ownedJob(c, t.scope, t.id);
    if (result.j.state !== state || result.auth.now >= Number(result.j.deadline_ms)) throw expired();
    return result;
  }
  async function fail(id: string) {
    // Expiry reconciliation also handles an unavailable store or a crashed worker.
    await pool.query(
      `UPDATE kidbot.generation_job SET state='failed',version=version+1
      WHERE id=$1 AND state IN ('queued','running')`,
      [id],
    );
  }
  async function execute(raw: string, t: Ticket) {
    try {
      await transact((c) => inFlight(c, t, 'queued'));
      const response = await fetch(url.origin + '/internal/execute-job', {
        method: 'POST',
        redirect: 'error',
        headers: { authorization: 'Bearer ' + options.serviceToken, 'x-kidbot-job': raw },
        signal: AbortSignal.any([t.abort.signal, AbortSignal.timeout(180000)]),
      });
      await transact((c) => inFlight(c, t, 'running'));
      const result = await boundedResult(response, t.activity);
      await transact(async (c) => {
        const { j, auth } = await inFlight(c, t, 'running');
        await c.query("UPDATE kidbot.generation_job SET state='completed',version=version+1 WHERE id=$1", [
          t.id,
        ]);
        await c.query('INSERT INTO kidbot.job_result(job_id,result,expires_at_ms) VALUES($1,$2,$3)', [
          t.id,
          JSON.stringify(result),
          auth.now + auth.outputLifetimeMs,
        ]);
        if (j.history_epoch === null) return;
        let history;
        try {
          history = await eligible(c, t.scope, 'history');
        } catch (error) {
          if (error instanceof ControlError) return;
          throw error;
        }
        const historyApproval = await c.query(
          "SELECT approval_id FROM kidbot.job_processor_scope WHERE job_id=$1 AND stage='history'",
          [j.id],
        );
        if (
          historyApproval.rows[0]?.approval_id !== history.approvalId ||
          Number(j.history_epoch) !== history.epochs.purposes.metadata_history
        )
          return;
        await c.query(
          `INSERT INTO kidbot.history_event(parent_id,child_id,grant_id,job_id,
          history_consent_epoch,outcome,created_at_ms,expires_at_ms) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            t.scope.parentId,
            t.scope.childId,
            t.scope.grantId,
            t.id,
            j.history_epoch,
            result.blocked ? 'safety_blocked' : 'completed',
            history.now,
            history.now + history.historyLifetimeMs,
          ],
        );
      });
    } catch {
      await fail(t.id).catch(() => {});
    } finally {
      delete t.input;
      pending.delete(hash(raw).toString('hex'));
    }
  }
  // Authenticate and check live core eligibility before the JSON parser sees child input.
  playRouter.use(['/jobs', '/assets'], (req, _res, next) => {
    void transact(async (c) => {
      const scope = await requireDeviceScope(c, req, pairing);
      if (
        req.method === 'POST' &&
        req.baseUrl.endsWith('/jobs') &&
        req.path === '/' &&
        req.header('x-kidbot-view') !== scope.viewId
      )
        throw expired();
      return eligible(c, scope);
    }).then(() => next(), next);
  });
  playRouter.post(
    '/jobs',
    express.json({ limit: '12kb' }),
    asyncRoute(async (req, res) => {
      const body = jobBody.safeParse(req.body),
        key = uuid.safeParse(req.header('idempotency-key'));
      if (!body.success || !key.success) throw bad();
      if (closed || pending.size >= 128) throw new ControlError(429, 'rate_limited');
      const raw = randomBytes(32).toString('base64url');
      const working = await transact(async (c) => {
        const scope = await requireDeviceScope(c, req, pairing);
        if (req.header('x-kidbot-view') !== scope.viewId) throw expired();
        const auth = await allStages(c, scope, body.data.activity);
        const existing = await c.query(
          'SELECT state FROM kidbot.generation_job WHERE grant_id=$1 AND idempotency_key=$2',
          [scope.grantId, key.data],
        );
        if (!existing.rowCount) {
          const count = await c.query(
            `SELECT count(*)::int count FROM kidbot.generation_job WHERE parent_id=$1
          AND state IN ('queued','running') AND deadline_ms>$2`,
            [scope.parentId, auth.now],
          );
          if (count.rows[0].count >= 8) throw new ControlError(429, 'rate_limited');
        }
        const inputDigest = createHmac('sha256', options.digestKey)
          .update(JSON.stringify(body.data))
          .digest();
        let id;
        try {
          id = await recordControlJob(
            c,
            {
              ...scope,
              purpose: 'core_play',
              activity: body.data.activity,
              idempotencyKey: key.data,
              processor: targets.execute,
              inputDigest,
              deadlineMs: auth.now + 180000,
            },
            now,
          );
        } catch (error) {
          if (error instanceof Error && error.message === 'idempotency conflict')
            throw new ControlError(409, 'idempotency_conflict');
          throw error;
        }
        if (existing.rowCount) {
          await ownedJob(c, scope, id);
          return { id, state: existing.rows[0].state, ticket: null };
        }
        for (const [stage, approval] of Object.entries(auth.approvals)) {
          await c.query('INSERT INTO kidbot.job_processor_scope(job_id,stage,approval_id) VALUES($1,$2,$3)', [
            id,
            stage,
            approval,
          ]);
        }
        let historyEpoch: null | number = null;
        try {
          const history = await eligible(c, scope, 'history');
          historyEpoch = history.epochs.purposes.metadata_history ?? null;
          await c.query("INSERT INTO kidbot.job_processor_scope VALUES($1,'history',$2)", [
            id,
            history.approvalId,
          ]);
        } catch (error) {
          if (!(error instanceof ControlError)) throw error;
        }
        await c.query(
          `INSERT INTO kidbot.job_execution(job_id,instance_id,ticket_hash,history_epoch) VALUES($1,$2,$3,$4)`,
          [id, instance, hash(raw), historyEpoch],
        );
        await touchDeviceForeground(c, scope.grantId, auth.now, pairing.lifetimes?.inactivityMs);
        return {
          id,
          state: 'queued',
          ticket: {
            id,
            scope,
            activity: body.data.activity,
            input: body.data.input,
            abort: new AbortController(),
          },
        };
      });
      if (working.ticket) {
        const t = working.ticket;
        pending.set(hash(raw).toString('hex'), t);
        const task = execute(raw, t);
        tasks.add(task);
        void task.finally(() => tasks.delete(task));
      }
      res.status(202).json({ id: working.id, state: working.state });
    }),
  );
  playRouter.get(
    '/jobs/:id',
    asyncRoute(async (req, res) => {
      const data = await transact(async (c) => {
        const scope = await requireDeviceScope(c, req, pairing);
        const { j, auth } = await ownedJob(c, scope, req.params.id!);
        if (j.state === 'completed') {
          const result = await c.query(
            'SELECT result FROM kidbot.job_result WHERE job_id=$1 AND expires_at_ms>$2',
            [j.id, auth.now],
          );
          if (!result.rows[0]) throw unavailable();
          return { id: j.id, state: j.state, result: result.rows[0].result };
        }
        if (['running', 'queued'].includes(j.state) && auth.now >= Number(j.deadline_ms)) {
          await c.query("UPDATE kidbot.generation_job SET state='failed',version=version+1 WHERE id=$1", [
            j.id,
          ]);
          j.state = 'failed';
        }
        return { id: j.id, state: j.state };
      });
      res.json(data);
    }),
  );
  playRouter.post(
    '/jobs/:id/cancel',
    asyncRoute(async (req, res) => {
      const id = await transact(async (c) => {
        const { j } = await ownedJob(c, await requireDeviceScope(c, req, pairing), req.params.id!);
        if (['queued', 'running', 'completed'].includes(j.state))
          await c.query(
            `UPDATE kidbot.generation_job
        SET state=CASE WHEN state='completed' THEN 'withheld' ELSE 'cancelled' END,version=version+1 WHERE id=$1`,
            [j.id],
          );
        return j.id;
      });
      for (const t of pending.values()) if (t.id === id) t.abort.abort();
      res.sendStatus(202);
    }),
  );
  playRouter.get(
    '/assets/:id',
    asyncRoute(async (req, res) => {
      if (!uuid.safeParse(req.params.id).success) throw unavailable();
      if (req.header('range')) throw new ControlError(416, 'range_unavailable');
      const chunk = (offset: number) =>
        transact(async (c) => {
          const scope = await requireDeviceScope(c, req, pairing);
          const a = (
            await c.query(
              `SELECT id,job_id,expires_at_ms FROM kidbot.private_asset WHERE id=$1 AND
        parent_id=$2 AND child_id=$3 AND grant_id=$4 AND state='available'`,
              [req.params.id, scope.parentId, scope.childId, scope.grantId],
            )
          ).rows[0];
          if (!a) throw unavailable();
          const { j, auth } = await ownedJob(c, scope, a.job_id);
          if (j.state !== 'completed' || auth.now >= Number(a.expires_at_ms)) throw unavailable();
          const bytes = (
            await c.query(
              'SELECT substring(png FROM $2::integer FOR 65536) png FROM kidbot.private_asset_bytes WHERE asset_id=$1',
              [a.id, offset + 1],
            )
          ).rows[0];
          if (!bytes) throw unavailable();
          return bytes.png as Buffer;
        });
      let block = await chunk(0);
      res
        .set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'none' })
        .type('image/png');
      const disconnected = new AbortController();
      res.once('close', () => disconnected.abort());
      try {
        let offset = 0;
        while (block.length) {
          disconnected.signal.throwIfAborted();
          if (!res.write(block)) await once(res, 'drain', { signal: disconnected.signal });
          if (block.length < 65536) break;
          offset += block.length;
          block = await chunk(offset);
        }
        res.end();
      } catch {
        res.destroy();
      }
    }),
  );
  internalRouter.use((req, _res, next) => {
    if (
      req.method !== 'POST' ||
      req.headers.origin ||
      req.headers.cookie ||
      !timingSafeEqual(hash(req.header('authorization') ?? ''), serviceDigest)
    ) {
      next(expired());
      return;
    }
    try {
      const t = pending.get(ticketFrom(req));
      if (!t) throw expired();
      void transact((c) => inFlight(c, t, req.path === '/claim' ? 'queued' : 'running')).then(
        () => next(),
        next,
      );
    } catch (error) {
      next(error);
    }
  });
  internalRouter.post(
    '/:stage',
    express.json({ limit: '3400kb' }),
    asyncRoute(async (req, res) => {
      const t = pending.get(ticketFrom(req));
      if (!t) throw expired();
      const stage = req.params.stage;
      const result = await transact(async (c) => {
        const { auth } = await inFlight(c, t, stage === 'claim' ? 'queued' : 'running');
        if (stage === 'claim') {
          if (!t.input) throw expired();
          await c.query("UPDATE kidbot.generation_job SET state='running',version=version+1 WHERE id=$1", [
            t.id,
          ]);
          return { activity: t.activity, ageBand: auth.ageBand, input: t.input };
        }
        if (stage === 'execute' || stage === 'release') return { allowed: true };
        if (stage === 'asset' && t.activity === 'story') {
          const data = z
            .object({
              pngBase64: z
                .string()
                .max(3333336)
                .regex(/^[A-Za-z0-9+/]+={0,2}$/),
            })
            .strict()
            .safeParse(req.body);
          if (!data.success) throw bad();
          const bytes = Buffer.from(data.data.pngBase64, 'base64');
          const check = await eligible(c, t.scope, 'asset');
          const {
            rows: [asset],
          } = await c.query(
            `INSERT INTO kidbot.private_asset
          (parent_id,child_id,grant_id,job_id,created_at_ms,expires_at_ms) VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
            [
              t.scope.parentId,
              t.scope.childId,
              t.scope.grantId,
              t.id,
              check.now,
              check.now + check.outputLifetimeMs,
            ],
          );
          await c.query('INSERT INTO kidbot.private_asset_bytes(asset_id,png) VALUES($1,$2)', [
            asset.id,
            bytes,
          ]);
          await c.query("UPDATE kidbot.private_asset SET state='available' WHERE id=$1", [asset.id]);
          return { assetId: asset.id };
        }
        if (!stage || !requiredStages(t.activity, options.mode).includes(stage as PlayStage)) throw expired();
        const expected = targets[stage as PlayStage];
        if (
          expected.processor !== req.body?.processor ||
          expected.project !== req.body?.project ||
          expected.model !== req.body?.model ||
          expected.endpoint !== req.body?.endpoint ||
          expected.modality !== req.body?.modality
        )
          throw expired();
        await eligible(c, t.scope, stage as PlayStage);
        return { allowed: true };
      });
      if (stage === 'claim') delete t.input;
      res.set('Cache-Control', 'no-store').json(result);
    }),
  );
  // A worker may be blocked on a remote call when another instance withdraws
  // authority. Abort its HTTP request as soon as the database fence is seen.
  let checking = false;
  const cancellation = setInterval(() => {
    if (checking || !pending.size) return;
    checking = true;
    const current = Array.from(pending.values());
    void pool
      .query<{ id: string }>(
        `SELECT id FROM kidbot.generation_job WHERE id=ANY($1::uuid[])
      AND state IN ('queued','running') AND deadline_ms>$2`,
        [current.map((t) => t.id), now()],
      )
      .then(
        ({ rows }) => {
          const active = new Set(rows.map((r) => r.id));
          for (const ticket of current) if (!active.has(ticket.id)) ticket.abort.abort();
        },
        () => {
          for (const ticket of current) ticket.abort.abort();
        },
      )
      .finally(() => {
        checking = false;
      });
  }, 2000);
  cancellation.unref();
  return {
    playRouter,
    internalRouter,
    whenIdle: () => Promise.all(Array.from(tasks)),
    async close() {
      closed = true;
      clearInterval(cancellation);
      for (const t of pending.values()) t.abort.abort();
      await Promise.allSettled(tasks);
    },
  };
}
