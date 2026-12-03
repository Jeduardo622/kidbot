import { createHash, randomUUID } from 'node:crypto';
import express, { Router, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { asyncRoute } from '../async-route.js';
import { ControlError } from './controlHttp.js';
import { ingestReceipt, purpose, purposeChoices, type VerifyReceipt } from './consentReceipts.js';
import { withControlTransaction } from './controlStore.js';
import { requireServingPermission } from './restoreGate.js';
import { actionDigest, consumeParentAction, requireParent, type ActionPart } from './parentIdentity.js';
import { enqueueConsentNotice, type ParentIdentityDependencies } from './parentIdentityServices.js';

export interface VerificationOrder {
  parentId: string;
  attemptId: string;
  noticeId: string;
  correlation: string;
  methodVersion: string;
  purposes: string[];
  digest: string;
  expiresAtMs: number;
}

export interface ConsentDependencies extends ParentIdentityDependencies {
  notice: { id: string; text: string };
  verifier: {
    issuer: string;
    begin(order: VerificationOrder, signal: AbortSignal): Promise<void>;
    verify: VerifyReceipt;
  };
}
const day = 86400000;
const uuid = z.string().uuid();
const version = z.number().int().positive().safe();
const age = z.enum(['4-6', '7-9', '10-12']);
const preset = z.enum(['blue_fox', 'green_turtle', 'gold_owl']);
const choices = purposeChoices.transform((values) => values.sort());
const consentRequest = z
  .object({
    noticeId: uuid,
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    relationship: z.literal(true),
    purposes: choices,
  })
  .strict();
const createChild = z
  .object({ receiptId: uuid, ageBand: age, preset, coversChild: z.literal(true), purposes: choices })
  .strict();

const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value);
  if (!result.success) throw new ControlError(400, 'invalid_request');
  return result.data;
};

async function currentNotice(client: PoolClient, d: ConsentDependencies, parentId: string) {
  const {
    rows: [n],
  } = await client.query(
    `SELECT n.id,n.policy_version AS "policyVersion",
    n.recipient_version AS "recipientVersion",n.method_version AS "methodVersion",encode(n.content_digest,'hex') AS digest
    FROM kidbot.notice_version n JOIN kidbot.current_notice c ON c.notice_id=n.id
    JOIN kidbot.parent_account p ON p.jurisdiction=c.jurisdiction
    WHERE n.id=$1 AND c.jurisdiction=$2 AND n.published_at_ms<=$3 AND p.id=$4 FOR SHARE OF c`,
    [d.notice.id, d.jurisdiction, d.now(), parentId],
  );
  if (!n || n.digest !== createHash('sha256').update(d.notice.text, 'utf8').digest('hex')) {
    throw new ControlError(503, 'policy_unavailable');
  }
  return { ...n, text: d.notice.text };
}

async function once(
  client: PoolClient,
  req: Request,
  parentId: string,
  op: string,
  parts: ActionPart[],
  now: number,
  change: () => Promise<string>,
): Promise<string> {
  const key = parse(uuid, req.get('Idempotency-Key'));
  const digest = actionDigest(op, parts);
  await client.query('DELETE FROM kidbot.parent_mutation WHERE parent_id=$1 AND expires_at_ms<=$2', [
    parentId,
    now,
  ]);
  const {
    rows: [previous],
  } = await client.query(
    `SELECT digest,result_id FROM kidbot.parent_mutation
    WHERE parent_id=$1 AND operation=$2 AND request_id=$3`,
    [parentId, op, key],
  );
  if (previous) {
    if (!digest.equals(previous.digest)) throw new ControlError(409, 'idempotency_conflict');
    return previous.result_id;
  }
  const id = await change();
  await client.query(
    'INSERT INTO kidbot.parent_mutation(parent_id,operation,request_id,digest,result_id,expires_at_ms) VALUES($1,$2,$3,$4,$5,$6)',
    [parentId, op, key, digest, id, now + day],
  );
  return id;
}

async function requireProfileConsent(
  c: PoolClient,
  d: ConsentDependencies,
  parentId: string,
  childId: string | null,
) {
  const result =
    childId === null
      ? await c.query(
          `SELECT 1 FROM kidbot.current_account_receipts($1,$2) e
        JOIN kidbot.verification_receipt v ON v.id=e.receipt_id WHERE v.issuer=$3 AND e.notice_id=$4 LIMIT 1`,
          [parentId, d.now(), d.verifier.issuer, d.notice.id],
        )
      : await c.query(
          `SELECT 1 FROM kidbot.effective_child_consent($1,$2,'core_play',$3) e
        JOIN kidbot.verification_receipt v ON v.id=e.receipt_id WHERE v.issuer=$4 AND e.notice_id=$5`,
          [parentId, childId, d.now(), d.verifier.issuer, d.notice.id],
        );
  if (!result.rowCount) throw new ControlError(403, 'consent_required');
}

export function createParentProfileIntake(d: ConsentDependencies) {
  const router = Router();
  const check: RequestHandler = (req, _res, next) => {
    void withControlTransaction(d.pool, async (c) => {
      const p = await requireParent(c, req, d.now);
      const id = req.method === 'PATCH' ? parse(uuid, req.params.id) : null;
      await requireProfileConsent(c, d, p.parentId, id);
      await currentNotice(c, d, p.parentId);
    }).then(() => next(), next);
  };
  router.post('/parent/children', check);
  router.patch('/parent/children/:id', check);
  return router;
}

export function createProfileIntentGuard(d: ConsentDependencies) {
  return async (c: PoolClient, parentId: string, action: string, parts: readonly ActionPart[]) => {
    if (action === 'profile.update') {
      await requireProfileConsent(c, d, parentId, parse(uuid, parts[0]));
    } else if (action === 'profile.create' || action === 'profile.enable') {
      await approvedReceipt(c, d, parentId, parse(uuid, parts[action === 'profile.create' ? 0 : 2]));
    } else throw new ControlError(400, 'invalid_request');
    await currentNotice(c, d, parentId);
  };
}

export function createParentConsentRouter(d: ConsentDependencies) {
  const router = Router();
  // The request, authenticated account and all mutations use the same database transaction.
  const owned = <T>(
    req: Request,
    work: (c: PoolClient, p: Awaited<ReturnType<typeof requireParent>>) => Promise<T>,
  ) => withControlTransaction(d.pool, async (c) => work(c, await requireParent(c, req, d.now)));
  router.get(
    '/parent/notices/current',
    asyncRoute(async (req, res) => {
      const notice = await owned(req, (c, p) => currentNotice(c, d, p.parentId));
      res.json(notice);
    }),
  );
  router.post(
    '/parent/notices/acknowledge',
    asyncRoute(async (req, res) => {
      const input = parse(z.object({ noticeId: uuid, digest: z.string() }).strict(), req.body);
      await owned(req, async (c, p) => {
        const n = await currentNotice(c, d, p.parentId);
        if (n.id !== input.noticeId || n.digest !== input.digest)
          throw new ControlError(409, 'version_conflict');
        const ack = await c.query(
          `INSERT INTO kidbot.notice_acknowledgement VALUES ($1,$2,$3,$4)
        ON CONFLICT DO NOTHING`,
          [p.parentId, p.sessionId, n.id, d.now()],
        );
        if (ack.rowCount)
          await enqueueConsentNotice(
            c,
            d,
            p.parentId,
            { noticeId: n.id, noticeText: n.text },
            d.now() + 7 * day,
          );
      });
      res.status(204).end();
    }),
  );
  router.post(
    '/parent/consent-attempts',
    asyncRoute(async (req, res) => {
      const input = parse(consentRequest, req.body);
      const id = await owned(req, async (c, p) => {
        const n = await currentNotice(c, d, p.parentId);
        if (n.id !== input.noticeId || n.digest !== input.digest)
          throw new ControlError(409, 'version_conflict');
        const parts = [n.id, n.digest, true, ...input.purposes];
        return once(c, req, p.parentId, 'consent.start', parts, d.now(), async () => {
          await consumeParentAction(c, req, p, 'consent.start', parts, d.now);
          const {
            rows: [ack],
          } = await c.query(
            `SELECT acknowledged_at_ms FROM kidbot.notice_acknowledgement
          WHERE parent_id=$1 AND notice_id=$2 AND session_id=$3`,
            [p.parentId, n.id, p.sessionId],
          );
          if (!ack) throw new ControlError(403, 'notice_required');
          const now = d.now();
          await c.query(
            "UPDATE kidbot.consent_attempt SET state='expired' WHERE parent_id=$1 AND state='pending' AND expires_at_ms<=$2",
            [p.parentId, now],
          );
          await c.query(
            `UPDATE kidbot.consent_attempt a SET state='renewal_required' FROM kidbot.parent_account p
          WHERE a.parent_id=p.id AND p.id=$1 AND a.state='pending' AND
          (a.notice_id<>$2 OR a.account_epoch<>p.security_epoch OR a.consent_generation<>p.consent_generation OR a.verifier_issuer<>$3)`,
            [p.parentId, n.id, d.verifier.issuer],
          );
          const attempt = randomUUID();
          const inserted = await c.query(
            `INSERT INTO kidbot.consent_attempt(id,parent_id,parent_session_id,notice_id,
          purposes,verifier_issuer,correlation,method_version,account_epoch,consent_generation,
          notice_delivered_at_ms,accepted_at_ms,expires_at_ms)
          SELECT $1,id,$3,$4,$5,$6,$7,$8,security_epoch,consent_generation,$9,$10,$11
          FROM kidbot.parent_account WHERE id=$2 ON CONFLICT DO NOTHING`,
            [
              attempt,
              p.parentId,
              p.sessionId,
              n.id,
              input.purposes,
              d.verifier.issuer,
              randomUUID(),
              n.methodVersion,
              ack.acknowledged_at_ms,
              now,
              now + 7 * day,
            ],
          );
          if (!inserted.rowCount) throw new ControlError(409, 'verification_pending');
          await c.query('INSERT INTO kidbot.verification_dispatch(attempt_id,next_at_ms) VALUES($1,$2)', [
            attempt,
            now,
          ]);
          return attempt;
        });
      });
      res.status(202).json({ id });
    }),
  );
  router.get(
    '/parent/setup',
    asyncRoute(async (req, res) => {
      const result = await owned(req, async (c, p) => {
        const notice = await currentNotice(c, d, p.parentId);
        const now = d.now();
        const receipts = await c.query(
          `SELECT r.receipt_id AS id,r.purposes FROM kidbot.current_account_receipts($1,$2) r
        JOIN kidbot.verification_receipt v ON v.id=r.receipt_id AND v.issuer=$3 ORDER BY r.issued_at_ms DESC`,
          [p.parentId, now, d.verifier.issuer],
        );
        const attempts = await c.query(
          `SELECT a.id,CASE
        WHEN (a.state='pending' AND a.expires_at_ms<=$2) OR (a.state='verified' AND r.valid_until_ms<=$2) THEN 'expired'
        WHEN a.state IN ('pending','verified') AND (a.notice_id<>$3 OR a.verifier_issuer<>$4 OR a.consent_generation<>p.consent_generation
          OR (a.state='pending' AND a.account_epoch<>p.security_epoch)) THEN 'renewal_required'
        WHEN a.state='pending' AND q.last_failure_at_ms IS NOT NULL THEN 'verification_unavailable'
        ELSE a.state END AS state FROM kidbot.consent_attempt a JOIN kidbot.parent_account p ON p.id=a.parent_id
        LEFT JOIN kidbot.verification_receipt r ON r.attempt_id=a.id
        LEFT JOIN kidbot.verification_dispatch q ON q.attempt_id=a.id
        WHERE a.parent_id=$1 ORDER BY a.accepted_at_ms DESC,a.id LIMIT 10`,
          [p.parentId, now, notice.id, d.verifier.issuer],
        );
        const children = await c.query(
          `SELECT c.id,c.age_band AS "ageBand",c.preset,c.version::int,
        CASE WHEN ('core_play'=ANY(perms.enabled)) THEN 'active' ELSE 'suspended' END AS state,
        coalesce(perms.bindings,'{}') AS bindings,perms.permissions
        FROM kidbot.child_profile c CROSS JOIN LATERAL (
          SELECT array_agg(t.purpose) FILTER(WHERE t.state='verified') AS enabled,
            jsonb_object_agg(t.purpose,t.epoch) FILTER(WHERE t.state='verified') AS bindings,
            jsonb_object_agg(t.purpose,jsonb_build_object('state',t.state,'epoch',t.epoch,'availableReceiptId',t.available_receipt_id)) AS permissions
          FROM kidbot.child_permissions(c.parent_id,c.id,$2,$3) t
        ) perms WHERE c.parent_id=$1 AND c.state IN ('active','suspended') ORDER BY c.created_at_ms,c.id`,
          [p.parentId, now, d.verifier.issuer],
        );
        return { notice, receipts: receipts.rows, attempts: attempts.rows, children: children.rows };
      });
      res.json(result);
    }),
  );
  router.post(
    '/parent/children',
    asyncRoute(async (req, res) => {
      const input = parse(createChild, req.body);
      const parts = [input.receiptId, input.ageBand, input.preset, true, ...input.purposes];
      const id = await owned(req, (c, p) =>
        once(c, req, p.parentId, 'profile.create', parts, d.now(), async () => {
          await consumeParentAction(c, req, p, 'profile.create', parts, d.now);
          await currentNotice(c, d, p.parentId);
          await approvedReceipt(c, d, p.parentId, input.receiptId);
          const {
            rows: [child],
          } = await c.query('SELECT kidbot.create_child($1,$2,$3,$4,$5,$6) AS id', [
            p.parentId,
            input.receiptId,
            input.ageBand,
            input.preset,
            input.purposes,
            d.now(),
          ]);
          return child.id;
        }),
      );
      res.status(201).json({ id });
    }),
  );
  router.patch(
    '/parent/children/:id',
    asyncRoute(async (req, res) => {
      const id = parse(uuid, req.params.id);
      const input = parse(z.object({ expectedVersion: version, ageBand: age, preset }).strict(), req.body);
      const parts = [id, input.expectedVersion, input.ageBand, input.preset];
      await owned(req, (c, p) =>
        once(c, req, p.parentId, 'profile.update', parts, d.now(), async () => {
          await consumeParentAction(c, req, p, 'profile.update', parts, d.now);
          await currentNotice(c, d, p.parentId);
          await requireProfileConsent(c, d, p.parentId, id);
          const updated = await c.query(
            `UPDATE kidbot.child_profile SET age_band=$4,preset=$5 WHERE
        id=$1 AND parent_id=$2 AND version=$3 AND state='active'`,
            [id, p.parentId, input.expectedVersion, input.ageBand, input.preset],
          );
          if (!updated.rowCount) throw new ControlError(409, 'version_conflict');
          return id;
        }),
      );
      res.status(204).end();
    }),
  );
  router.post(
    '/parent/children/:id/purposes',
    asyncRoute(async (req, res) => {
      const id = parse(uuid, req.params.id);
      const input = parse(
        z.object({ purpose, receiptId: uuid, expectedVersion: version }).strict(),
        req.body,
      );
      const parts = [id, input.purpose, input.receiptId, input.expectedVersion];
      await owned(req, (c, p) =>
        once(c, req, p.parentId, 'profile.enable', parts, d.now(), async () => {
          await consumeParentAction(c, req, p, 'profile.enable', parts, d.now);
          await currentNotice(c, d, p.parentId);
          await approvedReceipt(c, d, p.parentId, input.receiptId);
          const {
            rows: [child],
          } = await c.query(
            'SELECT version FROM kidbot.child_profile WHERE id=$1 AND parent_id=$2 FOR UPDATE',
            [id, p.parentId],
          );
          if (!child || Number(child.version) !== input.expectedVersion)
            throw new ControlError(409, 'version_conflict');
          const { rows: permissions } = await c.query('SELECT * FROM kidbot.child_permissions($1,$2,$3,$4)', [
            p.parentId,
            id,
            d.now(),
            d.verifier.issuer,
          ]);
          const scope = permissions.find((row) => row.purpose === input.purpose);
          if (
            !scope ||
            scope.available_receipt_id !== input.receiptId ||
            scope.state === 'verified' ||
            (input.purpose !== 'core_play' &&
              !permissions.some((row) => row.purpose === 'core_play' && row.state === 'verified'))
          )
            throw new ControlError(403, 'consent_required');
          if (scope.epoch !== null) {
            await c.query(
              `UPDATE kidbot.consent_binding SET ended_at_ms=$4,superseding_receipt_id=$5
          WHERE parent_id=$1 AND child_id=$2 AND purpose=$3 AND ended_at_ms IS NULL`,
              [p.parentId, id, input.purpose, d.now(), input.receiptId],
            );
          }
          await c.query('SELECT kidbot.bind_child_purpose($1,$2,$3,$4,$5,$6)', [
            p.parentId,
            id,
            input.purpose,
            input.receiptId,
            input.expectedVersion,
            d.now(),
          ]);
          return id;
        }),
      );
      res.status(204).end();
    }),
  );
  router.post(
    '/parent/children/:id/consent-revocations',
    asyncRoute(async (req, res) => {
      const id = parse(uuid, req.params.id);
      const input = parse(z.object({ purpose, expectedEpoch: version }).strict(), req.body);
      await owned(req, (c, p) =>
        once(
          c,
          req,
          p.parentId,
          'consent.withdraw',
          [id, input.purpose, input.expectedEpoch],
          d.now(),
          async () => {
            const match = await c.query(
              `SELECT id FROM kidbot.consent_binding WHERE parent_id=$1 AND child_id=$2
        AND purpose=$3 AND security_epoch=$4 AND ended_at_ms IS NULL`,
              [p.parentId, id, input.purpose, input.expectedEpoch],
            );
            if (!match.rowCount) throw new ControlError(409, 'version_conflict');
            await c.query('SELECT kidbot.withdraw_child_purpose($1,$2,$3,$4,$5)', [
              p.parentId,
              id,
              input.purpose,
              input.expectedEpoch,
              d.now(),
            ]);
            return id;
          },
        ),
      );
      res.status(204).end();
    }),
  );
  return router;
}

async function approvedReceipt(c: PoolClient, d: ConsentDependencies, parentId: string, id: string) {
  const { rowCount } = await c.query(
    `SELECT 1 FROM kidbot.current_account_receipts($1,$2) r
    JOIN kidbot.verification_receipt v ON v.id=r.receipt_id WHERE v.issuer=$3 AND r.receipt_id=$4 AND r.notice_id=$5`,
    [parentId, d.now(), d.verifier.issuer, id, d.notice.id],
  );
  if (!rowCount) throw new ControlError(403, 'consent_required');
}

export function createConsentCallback(d: ConsentDependencies) {
  const router = Router();
  router.post(
    '/',
    express.text({ type: 'application/jwt', limit: '16kb' }),
    asyncRoute(async (req, res) => {
      if (!req.is('application/jwt') || typeof req.body !== 'string')
        throw new ControlError(415, 'invalid_receipt');
      await ingestReceipt(d.pool, d.verifier.verify, req.body, d.now);
      res.status(202).end();
    }),
  );
  return router;
}

/** begin() must deduplicate the attempt ID. A lost response retries the same verifier transaction. */
export async function dispatchNextVerification(d: ConsentDependencies): Promise<boolean> {
  await requireServingPermission(d.attestStoreReady);
  const now = d.now();
  const lease = randomUUID();
  const {
    rows: [job],
  } = await d.pool.query(
    `WITH pending AS (
    SELECT q.attempt_id FROM kidbot.verification_dispatch q JOIN kidbot.consent_attempt a ON a.id=q.attempt_id
    JOIN kidbot.parent_account p ON p.id=a.parent_id JOIN kidbot.current_notice n ON n.jurisdiction=p.jurisdiction
    WHERE q.delivered_at_ms IS NULL AND q.next_at_ms<=$1 AND (q.lease_until_ms IS NULL OR q.lease_until_ms<=$1)
    AND p.state='active' AND p.security_epoch=a.account_epoch AND p.consent_generation=a.consent_generation
    AND a.state='pending' AND a.expires_at_ms>$1 AND n.notice_id=a.notice_id AND a.verifier_issuer=$3
    ORDER BY q.next_at_ms FOR UPDATE OF q SKIP LOCKED LIMIT 1)
    UPDATE kidbot.verification_dispatch q SET lease_id=$2,lease_until_ms=$1::bigint+60000
    FROM pending JOIN kidbot.consent_attempt a ON a.id=pending.attempt_id
    WHERE q.attempt_id=pending.attempt_id RETURNING a.id AS "attemptId",a.parent_id AS "parentId"`,
    [now, lease, d.verifier.issuer],
  );
  if (!job) return false;
  const result = await withControlTransaction(d.pool, async (c) => {
    const {
      rows: [parent],
    } = await c.query('SELECT state FROM kidbot.parent_account WHERE id=$1 FOR SHARE', [job.parentId]);
    if (parent?.state !== 'active') return false;
    const {
      rows: [order],
    } = await c.query(
      `SELECT a.id AS "attemptId",a.parent_id AS "parentId",
      a.notice_id AS "noticeId",a.correlation,a.method_version AS "methodVersion",a.purposes,
      encode(n.content_digest,'hex') AS digest,a.expires_at_ms::float8 AS "expiresAtMs",q.lease_until_ms
      FROM kidbot.verification_dispatch q JOIN kidbot.consent_attempt a ON a.id=q.attempt_id
      JOIN kidbot.parent_account p ON p.id=a.parent_id JOIN kidbot.current_notice current ON current.jurisdiction=p.jurisdiction
      JOIN kidbot.notice_version n ON n.id=current.notice_id AND n.id=a.notice_id
      WHERE a.id=$1 AND a.parent_id=$2 AND q.lease_id=$3 AND q.delivered_at_ms IS NULL AND a.verifier_issuer=$4
        AND a.state='pending' AND p.security_epoch=a.account_epoch AND p.consent_generation=a.consent_generation
      FOR SHARE OF current,a FOR UPDATE OF q`,
      [job.attemptId, job.parentId, lease, d.verifier.issuer],
    );
    if (!order) return false;
    const { lease_until_ms, ...verifiedOrder } = order;
    await requireServingPermission(d.attestStoreReady);
    const timeLeft = Math.min(Number(lease_until_ms), order.expiresAtMs) - d.now();
    if (timeLeft <= 0) return false;
    try {
      // A provider must support bounded, idempotent submission. Its eventual callback is a separate transaction.
      await d.verifier.begin(
        verifiedOrder as VerificationOrder,
        AbortSignal.timeout(Math.min(10000, timeLeft)),
      );
    } catch {
      await c.query(
        `UPDATE kidbot.verification_dispatch SET lease_id=NULL,lease_until_ms=NULL,last_failure_at_ms=$3,
        next_at_ms=$3::bigint+15000 WHERE attempt_id=$1 AND lease_id=$2`,
        [job.attemptId, lease, d.now()],
      );
      return new ControlError(503, 'verification_unavailable');
    }
    await c.query(
      `UPDATE kidbot.verification_dispatch SET lease_id=NULL,lease_until_ms=NULL,last_failure_at_ms=NULL,
      delivered_at_ms=$3 WHERE attempt_id=$1 AND lease_id=$2`,
      [job.attemptId, lease, d.now()],
    );
    return true;
  });
  if (result instanceof ControlError) throw result;
  return result;
}
