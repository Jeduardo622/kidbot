import { randomInt } from 'node:crypto';
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import { withControlTransaction } from './controlStore.js';
import { ControlError } from './controlHttp.js';
import { consumeParentAction, requireParent } from './parentIdentity.js';
import { createDeviceSessions } from './deviceRoutesSessions.js';
import {
  animals,
  charge,
  colors,
  digest,
  fiveMinutes,
  generateCode,
  phrase,
  secret,
  unavailable,
  validSecret,
  validateKeys,
  type PairingOptions,
} from './deviceRoutesSecurity.js';

interface ParentSession {
  parentId: string;
  sessionId: string;
}
type Platform = 'computer' | 'tablet' | 'phone' | 'other';
interface ActivationRow {
  id: string;
  state: string;
  expires_at_ms: string;
  version: string;
  platform: Platform;
  phrase_color: number;
  phrase_animal: number;
  review_id: string | null;
  parent_id: string | null;
  child_id: string | null;
}

export function createDevicePairing(options: PairingOptions) {
  validateKeys(options.keys);
  const { pool, now } = options;
  const hash = (type: string, value: string) => digest(options, type, value);
  const confirmation = (id: string, reviewId: string, childId: string) =>
    hash('physical-confirmation', JSON.stringify([id, reviewId, childId])).toString('base64url');

  async function startChallenge(previous: string | null, peer: string) {
    if (!(await options.canBootstrap())) throw new ControlError(503, 'policy_unavailable');
    // Accept only handles previously minted by this service. The browser
    // cannot choose (fix) a bootstrap credential for another device.
    const known =
      validSecret(previous) &&
      (
        await pool.query(
          `SELECT 1 FROM kidbot.pairing_start WHERE bootstrap_digest=$1 AND expires_at_ms>$2
       UNION ALL SELECT 1 FROM kidbot.activation WHERE bootstrap_digest=$1 AND expires_at_ms>$2 LIMIT 1`,
          [hash('bootstrap', previous), now()],
        )
      ).rowCount;
    const bootstrap = known && previous ? previous : secret();
    await charge(options, 'start', bootstrap, peer);
    const challenge = secret();
    const time = now();
    await pool.query(
      `INSERT INTO kidbot.pairing_start(bootstrap_digest,challenge_digest,created_at_ms,expires_at_ms)
       VALUES ($1,$2,$3,$4) ON CONFLICT (bootstrap_digest) DO UPDATE
       SET challenge_digest=EXCLUDED.challenge_digest,created_at_ms=EXCLUDED.created_at_ms,expires_at_ms=EXCLUDED.expires_at_ms`,
      [hash('bootstrap', bootstrap), hash('start', challenge), time, time + fiveMinutes],
    );
    return { bootstrap, challenge };
  }

  async function start(bootstrap: string, challenge: string, platform: Platform) {
    if (!validSecret(bootstrap) || !validSecret(challenge)) throw unavailable();
    if (!(await options.canBootstrap())) throw new ControlError(503, 'policy_unavailable');
    return withControlTransaction(pool, async (client) => {
      // Serialize the global live-code ceiling and code generation across processes.
      await client.query('SELECT pg_advisory_xact_lock(1864936201,2)');
      const time = now();
      const bootstrapDigest = hash('bootstrap', bootstrap);
      const token = await client.query(
        `DELETE FROM kidbot.pairing_start WHERE bootstrap_digest=$1 AND challenge_digest=$2
         AND created_at_ms<=$3 AND expires_at_ms>$3 RETURNING 1`,
        [bootstrapDigest, hash('start', challenge), time],
      );
      if (!token.rowCount) throw unavailable();
      await client.query(
        `UPDATE kidbot.activation SET state='cancelled',version=version+1,
         bootstrap_digest=NULL,confirmation_digest=NULL,code_digest=NULL WHERE bootstrap_digest=$1`,
        [bootstrapDigest],
      );
      const active = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM kidbot.activation WHERE state IN ('pending','awaiting_confirmation') AND expires_at_ms>$1",
        [time],
      );
      if (active.rows[0]!.n >= 10000) throw new ControlError(429, 'rate_limited');
      const expiresAtMs = time + fiveMinutes;
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = generateCode();
        const result = await client.query(
          `INSERT INTO kidbot.activation(bootstrap_digest,code_digest,platform,phrase_color,phrase_animal,created_at_ms,expires_at_ms)
           VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(code_digest) DO NOTHING RETURNING id`,
          [
            bootstrapDigest,
            hash('code', code),
            platform,
            randomInt(colors.length),
            randomInt(animals.length),
            time,
            expiresAtMs,
          ],
        );
        if (result.rowCount) return { code: code.slice(0, 5) + '-' + code.slice(5), expiresAtMs };
      }
      throw new ControlError(503, 'activation_unavailable');
    });
  }

  async function review(
    client: PoolClient,
    parent: ParentSession,
    displayCode: string,
    peer: string,
  ) {
    await charge(options, 'lookup', parent.parentId, peer, client);
    const code = displayCode.trim().toUpperCase().replace('-', '');
    if (!/^[BCDFGHJKLMNPQRSTVWXZ]{10}$/.test(code)) throw unavailable();
    const {
      rows: [activation],
    } = await client.query<ActivationRow>(
      "SELECT * FROM kidbot.activation WHERE code_digest=$1 AND state='pending' FOR UPDATE",
      [hash('code', code)],
    );
    const time = now();
    if (!activation || Number(activation.expires_at_ms) <= time) throw unavailable();
    const previous = await client.query<{ id: string }>(
      `SELECT id FROM kidbot.activation_review WHERE activation_id=$1 AND parent_id=$2
       AND parent_session_id=$3 AND activation_version=$4 AND expires_at_ms>$5`,
      [activation.id, parent.parentId, parent.sessionId, activation.version, time],
    );
    let reviewId = previous.rows[0]?.id;
    if (!reviewId) {
      const open = await client.query<{ n: number }>(
        `SELECT count(DISTINCT r.activation_id)::int AS n FROM kidbot.activation_review r
         JOIN kidbot.activation a ON a.id=r.activation_id WHERE r.parent_id=$1 AND r.expires_at_ms>$2
         AND a.state IN ('pending','awaiting_confirmation')`,
        [parent.parentId, time],
      );
      if (open.rows[0]!.n >= 2) throw new ControlError(429, 'rate_limited');
      const result = await client.query<{ id: string }>(
        `INSERT INTO kidbot.activation_review(activation_id,activation_version,parent_id,parent_session_id,created_at_ms,expires_at_ms)
         VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
        [
          activation.id,
          activation.version,
          parent.parentId,
          parent.sessionId,
          time,
          activation.expires_at_ms,
        ],
      );
      reviewId = result.rows[0]!.id;
    }
    return {
      reviewId,
      version: Number(activation.version),
      phrase: phrase(activation.phrase_color, activation.phrase_animal),
      platform: activation.platform,
      expiresAtMs: Number(activation.expires_at_ms),
    };
  }

  async function approve(
    client: PoolClient,
    req: Request,
    reviewId: string,
    version: number,
    childId: string,
    key: string,
  ) {
    const parent = await requireParent(client, req, now);
    const child = await client.query(
      'SELECT id FROM kidbot.child_profile WHERE id=$1 AND parent_id=$2 FOR UPDATE',
      [childId, parent.parentId],
    );
    if (!child.rowCount) throw unavailable();
    const {
      rows: [activation],
    } = await client.query<ActivationRow>(
      `SELECT a.* FROM kidbot.activation_review r JOIN kidbot.activation a ON a.id=r.activation_id
       WHERE r.id=$1 AND r.parent_id=$2 AND r.parent_session_id=$3 AND r.activation_version=$4
       AND a.version=r.activation_version AND a.state='pending' FOR UPDATE OF a`,
      [reviewId, parent.parentId, parent.sessionId, version],
    );
    if (!activation || Number(activation.expires_at_ms) <= now()) throw unavailable();
    if (!(await options.allowRenewal(client, parent.parentId, childId, now()))) {
      throw new ControlError(503, 'provider_not_approved');
    }
    await consumeParentAction(
      client,
      req,
      parent,
      'device.activate',
      [reviewId, version, childId],
      now,
    );
    const time = now();
    if (Number(activation.expires_at_ms) <= time) throw unavailable();
    const result = await client.query(
      `UPDATE kidbot.activation a SET state='awaiting_confirmation',version=a.version+1,review_id=$1,
       parent_id=p.id,child_id=c.id,parent_session_id=$4,shared_handoff=true,approved_at_ms=$5,
       account_epoch=p.security_epoch,child_epoch=c.security_epoch,core_consent_epoch=e.security_epoch,
       receipt_id=e.receipt_id,confirmation_digest=$6
       FROM kidbot.parent_account p,kidbot.child_profile c,kidbot.effective_child_consent($2,$3,'core_play',$5) e
       WHERE a.id=$7 AND p.id=$2 AND p.state='active' AND c.id=$3 AND c.parent_id=p.id AND c.state='active'`,
      [
        reviewId,
        parent.parentId,
        childId,
        parent.sessionId,
        time,
        hash('confirm', confirmation(activation.id, reviewId, childId)),
        activation.id,
      ],
    );
    if (!result.rowCount) throw unavailable();
    await client.query(
      `INSERT INTO kidbot.pairing_approval_result(review_id,request_key,parent_id,child_id) VALUES($1,$2,$3,$4)`,
      [reviewId, key, parent.parentId, childId],
    );
    // All approvals use the conservative shared-hardware handoff. There is
    // no client-provided separate-device flag that can preserve parent authority.
    const logout = await client.query(
      `UPDATE kidbot.parent_session SET revoked_at_ms=$1 WHERE id=$2 AND parent_id=$3 AND revoked_at_ms IS NULL`,
      [time, parent.sessionId, parent.parentId],
    );
    if (!logout.rowCount) throw unavailable();
    await client.query(
      `INSERT INTO kidbot.activation_handoff(activation_id,parent_id,parent_session_id,review_id,logged_out_at_ms)
       VALUES($1,$2,$3,$4,$5)`,
      [activation.id, parent.parentId, parent.sessionId, reviewId, time],
    );
    return {
      state: 'awaiting_confirmation' as const,
      phrase: phrase(activation.phrase_color, activation.phrase_animal),
    };
  }

  async function status(bootstrap: string) {
    if (!validSecret(bootstrap)) throw unavailable();
    const result = await withControlTransaction(pool, async (client) => {
      const bootstrapDigest = hash('bootstrap', bootstrap);
      // Follow the same account, profile, activation lock order as approval and revocation.
      const scope = await client.query<{ parent_id: string; child_id: string }>(
        `SELECT a.parent_id,a.child_id FROM kidbot.activation a
         JOIN kidbot.parent_account p ON p.id=a.parent_id
         JOIN kidbot.child_profile c ON c.parent_id=p.id AND c.id=a.child_id
         WHERE a.bootstrap_digest=$1 AND a.state='awaiting_confirmation' FOR SHARE OF p,c`,
        [bootstrapDigest],
      );
      const {
        rows: [row],
      } = await client.query<ActivationRow>(
        'SELECT * FROM kidbot.activation WHERE bootstrap_digest=$1 FOR UPDATE',
        [bootstrapDigest],
      );
      const time = now();
      if (!row) throw unavailable();
      if (time >= Number(row.expires_at_ms)) {
        await client.query(
          `UPDATE kidbot.activation SET state='expired',version=version+1,
          bootstrap_digest=NULL,code_digest=NULL,confirmation_digest=NULL WHERE id=$1`,
          [row.id],
        );
        return { error: 'activation_expired' as const };
      }
      const {
        rows: [poll],
      } = await client.query<{ next_at_ms: string; interval_ms: number }>(
        'SELECT next_at_ms,interval_ms FROM kidbot.pairing_poll WHERE activation_id=$1',
        [row.id],
      );
      const early = !!poll && Number(poll.next_at_ms) > time;
      const interval = early ? Math.min(poll.interval_ms * 2, 30000) : 5000;
      await client.query(
        `INSERT INTO kidbot.pairing_poll(activation_id,next_at_ms,interval_ms) VALUES($1,$2,$3)
        ON CONFLICT(activation_id) DO UPDATE SET next_at_ms=EXCLUDED.next_at_ms,interval_ms=EXCLUDED.interval_ms`,
        [row.id, time + interval, interval],
      );
      if (early) return { error: 'slow_down' as const, retryAfterSeconds: interval / 1000 };
      const state = {
        state: row.state,
        expiresAtMs: Number(row.expires_at_ms),
        version: Number(row.version),
        retryAfterSeconds: 5,
      };
      if (row.state === 'pending') return { state };
      if (
        row.state !== 'awaiting_confirmation' ||
        !row.parent_id ||
        !row.child_id ||
        !row.review_id
      )
        throw unavailable();
      if (scope.rows[0]?.parent_id !== row.parent_id || scope.rows[0]?.child_id !== row.child_id) {
        // Approval won a race with this poll. Defer the newly bound profile to
        // the next poll, which can take its account and profile locks first.
        return { state: { ...state, state: 'pending' } };
      }
      // A denied or failed policy read still charges this poll. A database
      // error inside the adapter must not roll the earlier backoff update back.
      await client.query('SAVEPOINT check_poll_policy');
      try {
        if (!(await options.allowRenewal(client, row.parent_id, row.child_id, now()))) {
          return { denial: new ControlError(503, 'provider_not_approved') };
        }
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT check_poll_policy');
        return { denial: new ControlError(503, 'policy_unavailable') };
      }
      const checkedAt = now();
      if (Number(row.expires_at_ms) <= checkedAt) return { error: 'activation_expired' as const };
      const profile = await client.query<{ preset: string }>(
        `SELECT c.preset FROM kidbot.child_profile c JOIN kidbot.activation a ON c.parent_id=a.parent_id AND c.id=a.child_id
         JOIN kidbot.parent_account p ON p.id=c.parent_id
         JOIN LATERAL kidbot.effective_child_consent(c.parent_id,c.id,'core_play',$2) e ON e.receipt_id=a.receipt_id
         WHERE a.id=$1 AND p.security_epoch=a.account_epoch AND c.security_epoch=a.child_epoch AND e.security_epoch=a.core_consent_epoch`,
        [row.id, checkedAt],
      );
      if (!profile.rows[0]) throw unavailable();
      return {
        state: {
          ...state,
          preset: profile.rows[0].preset,
          phrase: phrase(row.phrase_color, row.phrase_animal),
          confirmation: confirmation(row.id, row.review_id, row.child_id),
        },
      };
    });
    if (result.denial) throw result.denial;
    if (result.error) {
      const error = new ControlError(result.error === 'slow_down' ? 429 : 410, result.error);
      throw Object.assign(error, { retryAfterSeconds: result.retryAfterSeconds });
    }
    return result.state!;
  }

  async function cancel(bootstrap: string) {
    if (!validSecret(bootstrap)) throw unavailable();
    await pool.query(
      `UPDATE kidbot.activation SET state='cancelled',version=version+1,
      bootstrap_digest=NULL,code_digest=NULL,confirmation_digest=NULL WHERE bootstrap_digest=$1`,
      [hash('bootstrap', bootstrap)],
    );
  }
  return {
    startChallenge,
    start,
    review,
    approve,
    status,
    cancel,
    ...createDeviceSessions(options),
  };
}
