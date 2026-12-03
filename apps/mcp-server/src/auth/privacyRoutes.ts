import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import express, { type Request } from 'express';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { asyncRoute } from '../async-route.js';
import { ControlError } from './controlHttp.js';
import { withControlTransaction } from './controlStore.js';
import { requireServingPermission } from './restoreGate.js';
import { recordDeletion } from './controlWork.js';
import {
  actionCookie,
  consumeParentAction,
  digestHandle,
  parentCookie,
  readCookie,
  requireParent,
} from './parentIdentity.js';

const deletionCookie = '__Host-kb-deletion';
const uuid = z.string().uuid();
const scopeShape = { scope: z.enum(['account', 'child']), childId: uuid.nullable() };
const matchesScope = (s: { scope: string; childId: string | null }) =>
  (s.scope === 'account') === (s.childId === null);
const unavailable = () => new ControlError(404, 'resource_unavailable');
const invalid = () => new ControlError(400, 'invalid_request');
const cookieOpts = { secure: true, httpOnly: true, path: '/', sameSite: 'strict' } as const;
const day = 86400000;
type PrivacyOptions = { pool: Pool; now: () => number; attestStoreReady: () => Promise<boolean> };

// Each fixed query returns only exportable fields. Behind a parent cookie,
// a UUID cursor is a pagination selector. Credential/evidence tables never
// become general-purpose JSON exports.
const coreExportJoin = `JOIN LATERAL kidbot.effective_child_consent(c.parent_id,c.id,'core_play',$3) core
  ON core.notice_id=j.notice_id AND core.security_epoch=j.core_consent_epoch
  JOIN kidbot.parent_account parent ON parent.id=c.parent_id AND parent.security_epoch=j.account_epoch
  JOIN kidbot.device_grant grant_row ON grant_row.id=j.grant_id AND grant_row.security_epoch=j.grant_epoch
    AND grant_row.state='active' AND c.security_epoch=j.child_epoch
  WHERE EXISTS(SELECT 1 FROM kidbot.job_processor_scope p WHERE p.job_id=j.id AND p.stage='execute' AND p.approval_id=j.processor_approval_id)
    AND NOT EXISTS(SELECT 1 FROM kidbot.job_processor_scope p JOIN kidbot.processor_approval a ON a.id=p.approval_id
    WHERE p.job_id=j.id AND p.stage<>'history' AND (a.revoked_at_ms IS NOT NULL OR a.effective_at_ms>$3 OR a.expires_at_ms<=$3))
    AND`;
const exportCategories = [
  [
    'profiles',
    `SELECT c.id, jsonb_build_object('id',c.id,'ageBand',c.age_band,'preset',c.preset,'state',c.state) item
    FROM kidbot.child_profile c WHERE c.parent_id=$1 AND ($2::uuid IS NULL OR c.id=$2)
    AND c.state NOT IN ('deleting','deleted')`,
  ],
  [
    'purpose_choices',
    `SELECT b.id,jsonb_build_object('childId',c.id,'purpose',b.purpose,
    'effectiveAtMs',b.effective_at_ms,'endedAtMs',b.ended_at_ms,'noticeId',r.notice_id) item
    FROM kidbot.consent_binding b JOIN kidbot.child_profile c ON c.id=b.child_id
    JOIN kidbot.verification_receipt r ON r.id=b.receipt_id WHERE c.parent_id=$1
    AND ($2::uuid IS NULL OR c.id=$2) AND c.state NOT IN ('deleting','deleted')`,
  ],
  [
    'devices',
    `SELECT g.id,jsonb_build_object('childId',c.id,'state',g.state,'activatedAtMs',g.issued_at_ms,'lastUseMs',g.last_foreground_at_ms) item
    FROM kidbot.device_grant g JOIN kidbot.child_profile c ON c.id=g.child_id WHERE c.parent_id=$1
    AND ($2::uuid IS NULL OR c.id=$2) AND c.state NOT IN ('deleting','deleted')`,
  ],
  [
    'history',
    `SELECT h.id,jsonb_build_object('childId',c.id,'activity',j.activity,'atMs',h.created_at_ms,'outcome',h.outcome) item
    FROM kidbot.history_event h JOIN kidbot.generation_job j ON j.id=h.job_id JOIN kidbot.child_profile c ON c.id=h.child_id
    JOIN LATERAL kidbot.effective_child_consent(c.parent_id,c.id,'metadata_history',$3) auth ON auth.security_epoch=h.history_consent_epoch
    JOIN kidbot.job_processor_scope ps ON ps.job_id=j.id AND ps.stage='history'
    JOIN kidbot.processor_approval approval ON approval.id=ps.approval_id AND approval.notice_id=auth.notice_id
      AND approval.purpose='metadata_history' AND approval.revoked_at_ms IS NULL AND approval.effective_at_ms<=$3 AND approval.expires_at_ms>$3
    WHERE c.parent_id=$1 AND ($2::uuid IS NULL OR c.id=$2) AND h.expires_at_ms>$3 AND c.state NOT IN ('deleting','deleted')`,
  ],
  [
    'creations',
    `SELECT j.id,jsonb_build_object('childId',c.id,'activity',j.activity,'createdAtMs',j.created_at_ms,'result',r.result) item
    FROM kidbot.job_result r JOIN kidbot.generation_job j ON j.id=r.job_id JOIN kidbot.child_profile c ON c.id=j.child_id
    ${coreExportJoin} c.parent_id=$1 AND ($2::uuid IS NULL OR c.id=$2) AND j.state='completed' AND r.expires_at_ms>$3 AND c.state NOT IN ('deleting','deleted')`,
  ],
  [
    'artwork',
    `SELECT a.id,jsonb_build_object('childId',c.id,'assetId',a.id,'pngBase64',encode(b.png,'base64')) item
    FROM kidbot.private_asset a JOIN kidbot.private_asset_bytes b ON b.asset_id=a.id JOIN kidbot.child_profile c ON c.id=a.child_id
    JOIN kidbot.generation_job j ON j.id=a.job_id AND j.state='completed'
    ${coreExportJoin} c.parent_id=$1 AND ($2::uuid IS NULL OR c.id=$2) AND a.state='available' AND a.expires_at_ms>$3 AND c.state NOT IN ('deleting','deleted')`,
  ],
] as const;

export function createPrivacyRouter({ pool, now, attestStoreReady }: PrivacyOptions) {
  const router = express.Router();
  const tx = <T>(fn: (c: PoolClient) => Promise<T>) => withControlTransaction(pool, fn);
  async function exportNotice(c: PoolClient, parentId: string) {
    await requireServingPermission(attestStoreReady);
    const {
      rows: [policy],
    } = await c.query(
      `SELECT n.notice_id,r.valid_from_ms,r.valid_until_ms FROM kidbot.parent_account p
      JOIN kidbot.current_notice n ON n.jurisdiction=p.jurisdiction JOIN kidbot.retention_policy r ON r.notice_id=n.notice_id
      WHERE p.id=$1 FOR SHARE OF n,r`,
      [parentId],
    );
    const time = now();
    if (!policy || Number(policy.valid_from_ms) > time || Number(policy.valid_until_ms) <= time)
      throw new ControlError(503, 'policy_unavailable');
    return policy.notice_id;
  }
  async function ownedExport(c: PoolClient, req: Request, id: string) {
    const parent = await requireParent(c, req, now);
    const notice = await exportNotice(c, parent.parentId);
    const {
      rows: [e],
    } = await c.query(
      `SELECT x.child_id,x.expires_at_ms FROM kidbot.private_export x
      JOIN kidbot.parent_account p ON p.id=x.parent_id AND p.security_epoch=x.account_epoch
      LEFT JOIN kidbot.child_profile child ON child.id=x.child_id AND child.parent_id=p.id
      WHERE x.id=$1 AND x.parent_id=$2 AND x.expires_at_ms>$3 AND x.notice_id=$4
      AND (x.child_id IS NULL OR child.state NOT IN ('deleting','deleted'))
      AND NOT EXISTS(SELECT 1 FROM kidbot.private_export_scope snap LEFT JOIN kidbot.child_profile c ON c.id=snap.child_id
        WHERE snap.export_id=x.id AND (c.id IS NULL OR c.security_epoch<>snap.security_epoch OR c.state IN ('deleting','deleted')))
      AND NOT EXISTS(SELECT 1 FROM kidbot.child_profile c WHERE c.parent_id=p.id AND (x.child_id IS NULL OR x.child_id=c.id)
        AND c.state NOT IN ('deleting','deleted') AND NOT EXISTS(SELECT 1 FROM kidbot.private_export_scope snap WHERE snap.export_id=x.id AND snap.child_id=c.id))
      `,
      [id, parent.parentId, now(), notice],
    );
    if (!e) throw unavailable();
    return { parentId: parent.parentId, childId: e.child_id };
  }
  router.post(
    '/exports',
    express.json({ limit: '2kb' }),
    asyncRoute(async (req, res) => {
      const b = z.object(scopeShape).strict().refine(matchesScope).safeParse(req.body);
      const key = uuid.safeParse(req.header('idempotency-key'));
      if (!b.success || !key.success) throw invalid();
      const { scope, childId } = b.data;
      const result = await tx(async (c) => {
        const p = await requireParent(c, req, now);
        const prior = (
          await c.query(
            'SELECT id,child_id FROM kidbot.private_export WHERE parent_id=$1 AND request_key=$2 AND expires_at_ms>$3',
            [p.parentId, key.data, now()],
          )
        ).rows[0];
        if (prior) {
          if (prior.child_id !== childId) throw new ControlError(409, 'idempotency_conflict');
          await ownedExport(c, req, prior.id);
          return prior.id;
        }
        if (
          childId &&
          !(
            await c.query(
              "SELECT id FROM kidbot.child_profile WHERE id=$1 AND parent_id=$2 AND state NOT IN ('deleting','deleted')",
              [childId, p.parentId],
            )
          ).rowCount
        )
          throw unavailable();
        await consumeParentAction(c, req, p, 'privacy.export', [scope, childId], now);
        const notice = await exportNotice(c, p.parentId);
        const created = (
          await c.query(
            `INSERT INTO kidbot.private_export(request_key,parent_id,child_id,account_epoch,created_at_ms,expires_at_ms,notice_id)
        SELECT $1,id,$3,security_epoch,$4,$5,$6 FROM kidbot.parent_account WHERE id=$2 RETURNING id`,
            [key.data, p.parentId, childId, now(), now() + day, notice],
          )
        ).rows[0].id;
        await c.query(
          `INSERT INTO kidbot.private_export_scope(export_id,child_id,security_epoch)
        SELECT $1,id,security_epoch FROM kidbot.child_profile WHERE parent_id=$2 AND ($3::uuid IS NULL OR id=$3)
        AND state NOT IN ('deleting','deleted')`,
          [created, p.parentId, childId],
        );
        return created;
      });
      res.status(202).json({ id: result, state: 'ready' });
    }),
  );
  router.get(
    '/exports/:id',
    asyncRoute(async (req, res) => {
      if (!uuid.safeParse(req.params.id).success) throw unavailable();
      const id = req.params.id!;
      await tx((c) => ownedExport(c, req, id));
      res
        .set({
          'Cache-Control': 'no-store',
          'Content-Disposition': 'attachment; filename="kidbot-export.json"',
        })
        .type('application/json');
      const disconnected = new AbortController();
      res.once('close', () => disconnected.abort());
      const write = async (text: string) => {
        disconnected.signal.throwIfAborted();
        if (!res.write(text)) await once(res, 'drain', { signal: disconnected.signal });
      };
      try {
        await write('{"format":"kidbot-retained-v1"');
        for (const [category, sql] of exportCategories) {
          await write(',' + JSON.stringify(category) + ':[');
          let after: string | null = null,
            separator = '';
          for (;;) {
            const items = await tx(async (c) => {
              const scope = await ownedExport(c, req, id);
              return (
                await c.query<{ id: string; item: unknown }>(
                  `SELECT id,item FROM (${sql}) data
              WHERE $3::bigint>=0 AND ($4::uuid IS NULL OR id>$4) ORDER BY id LIMIT $5`,
                  [scope.parentId, scope.childId, now(), after, category === 'artwork' ? 1 : 32],
                )
              ).rows;
            });
            if (!items.length) break;
            for (const item of items) {
              const bytes = Buffer.from(separator + JSON.stringify(item.item));
              for (let pos = 0; pos < bytes.length; pos += 65536) {
                await tx(async (c) => {
                  const scope = await ownedExport(c, req, id);
                  const current = await c.query(`SELECT 1 FROM (${sql}) data WHERE $3::bigint>=0 AND id=$4`, [
                    scope.parentId,
                    scope.childId,
                    now(),
                    item.id,
                  ]);
                  if (!current.rowCount) throw unavailable();
                });
                disconnected.signal.throwIfAborted();
                if (!res.write(bytes.subarray(pos, pos + 65536)))
                  await once(res, 'drain', { signal: disconnected.signal });
              }
              separator = ',';
              after = item.id;
            }
          }
          await write(']');
        }
        res.end('}');
      } catch {
        res.destroy();
      }
    }),
  );
  router.post(
    '/deletions',
    express.json({ limit: '2kb' }),
    asyncRoute(async (req, res) => {
      const b = z
        .object({ ...scopeShape, expectedVersion: z.number().int().positive().safe() })
        .strict()
        .refine(matchesScope)
        .safeParse(req.body);
      if (!b.success || !uuid.safeParse(req.header('idempotency-key')).success) throw invalid();
      const { scope, childId, expectedVersion } = b.data;
      const handle = randomBytes(32).toString('base64url');
      const requestKey = req.header('idempotency-key')!;
      const parentHandle = readCookie(req, parentCookie),
        actionHandle = readCookie(req, actionCookie);
      if (!parentHandle || !actionHandle) throw new ControlError(401, 'authentication_required');
      const sessionHash = digestHandle(parentHandle),
        actionHash = digestHandle(actionHandle);
      const requestDigest = digestHandle(JSON.stringify([scope, childId, expectedVersion]));
      const id = await tx(async (c) => {
        await requireServingPermission(attestStoreReady);
        const replay = (
          await c.query(
            `SELECT deletion_id FROM kidbot.deletion_retry WHERE session_hash=$1 AND request_key=$2
        AND action_hash=$3 AND request_digest=$4 AND expires_at_ms>$5`,
            [sessionHash, requestKey, actionHash, requestDigest, now()],
          )
        ).rows[0];
        let id = replay?.deletion_id;
        if (!id) {
          const p = await requireParent(c, req, now);
          await consumeParentAction(c, req, p, 'privacy.delete', [scope, childId, expectedVersion], now);
          try {
            id = await recordDeletion(c, { parentId: p.parentId, childId, expectedVersion }, now());
          } catch (e) {
            if (e instanceof Error && e.message === 'scope unavailable') throw unavailable();
            throw e;
          }
          await c.query(
            `INSERT INTO kidbot.deletion_retry(session_hash,request_key,action_hash,request_digest,deletion_id,expires_at_ms)
          VALUES($1,$2,$3,$4,$5,$6)`,
            [sessionHash, requestKey, actionHash, requestDigest, id, now() + 30000],
          );
        }
        await c.query(
          'INSERT INTO kidbot.deletion_status_key(digest,deletion_id,expires_at_ms) VALUES($1,$2,$3)',
          [digestHandle(handle), id, now() + 90 * day],
        );
        return id;
      });
      res.cookie(deletionCookie, handle, { ...cookieOpts, maxAge: 90 * day });
      res.clearCookie(actionCookie, cookieOpts);
      if (scope === 'account') res.clearCookie(parentCookie, cookieOpts);
      res.status(202).json({ id, state: 'access_blocked' });
    }),
  );
  router.get(
    ['/deletion-status', '/deletions/:id'],
    asyncRoute(async (req, res) => {
      const requested = req.params.id;
      const result = await tx(async (c) => {
        let id: string;
        if (requested) {
          if (!uuid.safeParse(requested).success) throw unavailable();
          const p = await requireParent(c, req, now);
          const row = (
            await c.query('SELECT id FROM kidbot.deletion_request WHERE id=$1 AND parent_id=$2', [
              requested,
              p.parentId,
            ])
          ).rows[0];
          if (!row) throw unavailable();
          id = row.id;
        } else {
          const h = readCookie(req, deletionCookie);
          if (!h || !/^[A-Za-z0-9_-]{43}$/.test(h)) throw unavailable();
          const row = (
            await c.query(
              'SELECT deletion_id FROM kidbot.deletion_status_key WHERE digest=$1 AND expires_at_ms>$2',
              [digestHandle(h), now()],
            )
          ).rows[0];
          if (!row) throw unavailable();
          id = row.deletion_id;
        }
        const r = (await c.query('SELECT state FROM kidbot.deletion_request WHERE id=$1', [id])).rows[0];
        const steps = (
          await c.query(
            'SELECT component,state FROM kidbot.deletion_step WHERE deletion_id=$1 ORDER BY component',
            [id],
          )
        ).rows;
        return { id, state: r.state, steps };
      });
      res.json(result);
    }),
  );
  return router;
}
