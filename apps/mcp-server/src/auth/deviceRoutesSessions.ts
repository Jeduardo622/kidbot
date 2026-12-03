import { confirmApprovedDevice } from './deviceConfirmation.js';
import { findDelivery, liveGrant, remember, replay, type GrantRow } from './deviceDelivery.js';
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import { withControlTransaction } from './controlStore.js';
import { ControlError } from './controlHttp.js';
import { readCookie } from './parentIdentity.js';
import { deviceLifetimeDefaults } from './deviceGrants.js';
import {
  denied,
  deviceCookies,
  digest,
  secret,
  unavailable,
  validSecret,
  type PairingOptions,
} from './deviceRoutesSecurity.js';

async function byDevice(client: PoolClient, options: PairingOptions, device: string, session: string) {
  if (!validSecret(device) || !validSecret(session)) throw denied();
  const deviceHash = digest(options, 'device', device);
  const {
    rows: [hint],
  } = await client.query<{ id: string }>('SELECT id FROM kidbot.device_grant WHERE credential_digest=$1', [
    deviceHash,
  ]);
  const row = hint && (await liveGrant(client, options, hint.id));
  if (!row || !row.credential_digest.equals(deviceHash)) throw denied();
  if (!row.session_digest || !row.session_id || !row.session_expires_at_ms)
    throw new ControlError(401, 'session_expired');
  if (!row.session_digest.equals(digest(options, 'session', session))) throw denied();
  return {
    parentId: row.parent_id,
    childId: row.child_id,
    grantId: row.id,
    sessionId: row.session_id,
    viewId: digest(options, 'display-scope', row.id).toString('base64url'),
    preset: row.preset,
    ageBand: row.age_band,
    version: Number(row.credential_revision),
    expiresAtMs: Number(row.session_expires_at_ms),
    grantExpiresAtMs: Number(row.expires_at_ms),
  };
}

export function requireDeviceScope(client: PoolClient, req: Request, options: PairingOptions) {
  return byDevice(
    client,
    options,
    readCookie(req, deviceCookies.device) ?? '',
    readCookie(req, deviceCookies.session) ?? '',
  );
}

/** Caller has locked and authorized this grant for an explicit foreground action. */
export async function touchDeviceForeground(
  client: PoolClient,
  grantId: string,
  time: number,
  inactivityMs = deviceLifetimeDefaults.inactivityMs,
) {
  await client.query(
    `UPDATE kidbot.device_grant SET version=version+1,last_foreground_at_ms=$2,
    inactivity_expires_at_ms=least(expires_at_ms,$3) WHERE id=$1 AND state='active'
    AND last_foreground_at_ms<$2 AND least(expires_at_ms,inactivity_expires_at_ms)>$2`,
    [grantId, time, time + inactivityMs],
  );
}

/** The worker still performs its own authoritative stage checks. These
 * cancellation signals release queued buffers and reserved assets promptly.
 */
export async function revokeDevice(
  client: PoolClient,
  parentId: string,
  grantId: string,
  time: number,
  actor: 'device' | 'parent',
) {
  await client.query('SELECT id FROM kidbot.parent_account WHERE id=$1 FOR UPDATE', [parentId]);
  const {
    rows: [row],
  } = await client.query<{ child_id: string; security_epoch: string }>(
    `UPDATE kidbot.device_grant SET state='revoked',revoked_at_ms=$3,security_epoch=security_epoch+1,version=version+1
     WHERE parent_id=$1 AND id=$2 AND state='active' RETURNING child_id,security_epoch`,
    [parentId, grantId, time],
  );
  if (!row) return;
  await client.query("UPDATE kidbot.play_session SET state='revoked' WHERE grant_id=$1 AND state='active'", [
    grantId,
  ]);
  await client.query(
    `UPDATE kidbot.generation_job SET state=CASE WHEN state='queued' THEN 'cancelled' ELSE 'withheld' END,
    version=version+1 WHERE grant_id=$1 AND state IN ('queued','running','completed')`,
    [grantId],
  );
  await client.query(
    `UPDATE kidbot.private_asset SET state='purge_pending'
    WHERE grant_id=$1 AND state IN ('reserved','available')`,
    [grantId],
  );
  await client.query(
    'UPDATE kidbot.device_delivery SET envelope=NULL WHERE grant_id=$1 AND envelope IS NOT NULL',
    [grantId],
  );
  await client.query(
    `INSERT INTO kidbot.audit_event(parent_id,child_id,target_id,actor_kind,action,security_epoch,created_at_ms)
    VALUES($1,$2,$3,$4,'grant_revoked',$5,$6)`,
    [parentId, row.child_id, grantId, actor, row.security_epoch, time],
  );
  await client.query(
    `INSERT INTO kidbot.outbox_event(parent_id,child_id,kind,security_epoch,due_at_ms,grant_id)
    VALUES($1,$2,'grant_revoked',$3,$4,$5)`,
    [parentId, row.child_id, row.security_epoch, time, grantId],
  );
}

export function createDeviceSessions(options: PairingOptions) {
  const { pool, now } = options;
  const lifetimes = options.lifetimes ?? deviceLifetimeDefaults;
  const hash = (type: string, value: string) => digest(options, type, value);
  async function authorizeRenewal(client: PoolClient, grant: GrantRow) {
    if (!(await options.allowRenewal(client, grant.parent_id, grant.child_id, now()))) {
      throw new ControlError(503, 'provider_not_approved');
    }
  }
  async function confirm(bootstrap: string, confirmation: string, version: number, key: string) {
    if (!validSecret(bootstrap) || !validSecret(confirmation)) throw unavailable();
    const value = await confirmApprovedDevice(
      {
        ...options,
        authorizeDelivery: async (client, parentId, childId, time) => {
          if (!(await options.allowRenewal(client, parentId, childId, time)))
            throw new ControlError(503, 'provider_not_approved');
        },
      },
      {
        bootstrapDigest: hash('bootstrap', bootstrap),
        confirmationDigest: hash('confirm', confirmation),
        expectedVersion: version,
        requestKey: key,
      },
    );
    if (!value) throw unavailable();
    return value;
  }

  async function renew(device: string, version: number, key: string) {
    if (!validSecret(device)) throw denied();
    const spent = hash('device', device);
    const value = await withControlTransaction(pool, async (client) => {
      const {
        rows: [hint],
      } = await client.query<{ id: string }>(
        `SELECT id FROM kidbot.device_grant WHERE credential_digest=$1 UNION ALL
         SELECT grant_id FROM kidbot.device_delivery WHERE kind='renewal' AND spent_digest=$1 LIMIT 1`,
        [spent],
      );
      const grant = hint && (await liveGrant(client, options, hint.id));
      if (!grant) throw denied();
      if (!grant.credential_digest.equals(spent)) {
        const receipt = await findDelivery(client, 'renewal', spent);
        if (receipt) {
          const repeated = await replay(options, 'renewal', receipt, grant, version, key);
          if (repeated) {
            await authorizeRenewal(client, grant);
            return repeated;
          }
          // Return the denial only after committing family revocation.
          await revokeDevice(client, grant.parent_id, grant.id, now(), 'device');
        }
        return null;
      }
      if (Number(grant.credential_revision) !== version) throw new ControlError(409, 'version_conflict');
      await authorizeRenewal(client, grant);
      const time = now();
      const expiresAtMs = Math.min(
        time + lifetimes.sessionMs,
        Number(grant.expires_at_ms),
        Number(grant.inactivity_expires_at_ms),
      );
      if (time >= expiresAtMs) throw denied();
      const next = {
        device: secret(),
        session: secret(),
        version: version + 1,
        expiresAtMs,
        grantExpiresAtMs: Number(grant.expires_at_ms),
      };
      await client.query(
        `UPDATE kidbot.device_grant SET version=version+1,credential_revision=credential_revision+1,
        credential_digest=$2 WHERE id=$1`,
        [grant.id, hash('device', next.device)],
      );
      await client.query(
        "UPDATE kidbot.play_session SET state='revoked' WHERE grant_id=$1 AND state='active'",
        [grant.id],
      );
      const {
        rows: [session],
      } = await client.query<{ id: string }>(
        `INSERT INTO kidbot.play_session(parent_id,child_id,grant_id,
        account_epoch,child_epoch,core_consent_epoch,grant_epoch,credential_digest,issued_at_ms,expires_at_ms)
        SELECT parent_id,child_id,id,account_epoch,child_epoch,core_consent_epoch,security_epoch,$2,$3,$4
        FROM kidbot.device_grant WHERE id=$1 RETURNING id`,
        [grant.id, hash('session', next.session), time, expiresAtMs],
      );
      await remember(client, options, 'renewal', spent, null, key, version, grant.id, session!.id, next);
      return next;
    });
    if (!value) throw denied();
    return value;
  }

  async function session(device: string, play: string, foreground = false) {
    return withControlTransaction(pool, async (client) => {
      const value = await byDevice(client, options, device, play);
      if (!(await options.allowRenewal(client, value.parentId, value.childId, now())))
        throw new ControlError(503, 'provider_not_approved');
      if (foreground) await touchDeviceForeground(client, value.grantId, now(), lifetimes.inactivityMs);
      return {
        preset: value.preset,
        ageBand: value.ageBand,
        viewId: value.viewId,
        version: value.version,
        expiresAtMs: value.expiresAtMs,
      };
    });
  }
  async function logout(device: string) {
    if (!validSecret(device)) return;
    await withControlTransaction(pool, async (client) => {
      const {
        rows: [grant],
      } = await client.query<{ id: string; parent_id: string }>(
        `SELECT id,parent_id FROM kidbot.device_grant WHERE credential_digest=$1 UNION ALL
         SELECT g.id,g.parent_id FROM kidbot.device_delivery d JOIN kidbot.device_grant g ON g.id=d.grant_id
         WHERE d.kind='renewal' AND d.spent_digest=$1 LIMIT 1`,
        [hash('device', device)],
      );
      if (grant) await revokeDevice(client, grant.parent_id, grant.id, now(), 'device');
    });
  }
  async function renewalVersion(device: string) {
    if (!validSecret(device)) throw denied();
    return withControlTransaction(pool, async (client) => {
      const value = hash('device', device);
      const {
        rows: [hint],
      } = await client.query<{ id: string }>(
        'SELECT id FROM kidbot.device_grant WHERE credential_digest=$1',
        [value],
      );
      const row = hint && (await liveGrant(client, options, hint.id));
      if (!row || !row.credential_digest.equals(value)) throw denied();
      await authorizeRenewal(client, row);
      return { version: Number(row.credential_revision) };
    });
  }
  return { confirm, renew, session, logout, renewalVersion };
}
