import { createHmac, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { CompactEncrypt, compactDecrypt } from 'jose';

export interface DeviceDeliveryOptions {
  keys: { digest: Buffer; envelope: Buffer };
  now: () => number;
}
export const retryMs = 30000;
export const secret = () => randomBytes(32).toString('base64url');
export const validSecret = (input: unknown): input is string =>
  typeof input === 'string' && /^[A-Za-z0-9_-]{43}$/.test(input);
export function validateKeys(keys: DeviceDeliveryOptions['keys']) {
  if (
    !Buffer.isBuffer(keys.digest) ||
    keys.digest.length !== 32 ||
    !Buffer.isBuffer(keys.envelope) ||
    keys.envelope.length !== 32 ||
    keys.digest.equals(keys.envelope)
  ) {
    throw new Error('Distinct 256-bit device digest and envelope keys required');
  }
}
export const digest = (options: DeviceDeliveryOptions, purpose: string, value: string): Buffer =>
  createHmac('sha256', options.keys.digest).update(purpose).update('\0').update(value).digest();

export interface DeliveredCredentials {
  device: string;
  session: string;
  version: number;
  expiresAtMs: number;
  grantExpiresAtMs: number;
}
export async function sealDelivery(
  options: DeviceDeliveryOptions,
  binding: string,
  value: DeliveredCredentials,
) {
  return new CompactEncrypt(Buffer.from(JSON.stringify(value)))
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM', typ: 'kidbot-device-retry', kid: binding })
    .encrypt(options.keys.envelope);
}
export async function openDelivery(options: DeviceDeliveryOptions, binding: string, envelope: string) {
  const result = await compactDecrypt(envelope, options.keys.envelope, {
    keyManagementAlgorithms: ['dir'],
    contentEncryptionAlgorithms: ['A256GCM'],
  });
  if (result.protectedHeader.kid !== binding || result.protectedHeader.typ !== 'kidbot-device-retry') {
    throw new Error('Device delivery invalid');
  }
  const value = JSON.parse(new TextDecoder().decode(result.plaintext)) as DeliveredCredentials;
  if (
    !validSecret(value.device) ||
    !validSecret(value.session) ||
    !Number.isSafeInteger(value.version) ||
    !Number.isSafeInteger(value.expiresAtMs) ||
    !Number.isSafeInteger(value.grantExpiresAtMs)
  )
    throw new Error('Device delivery invalid');
  return value;
}

export interface GrantRow {
  id: string;
  activation_id: string;
  device_id: string;
  parent_id: string;
  child_id: string;
  credential_digest: Buffer;
  credential_revision: string;
  expires_at_ms: string;
  inactivity_expires_at_ms: string;
  security_epoch: string;
  preset: string;
  age_band: '4-6' | '7-9' | '10-12';
  session_id: string | null;
  session_digest: Buffer | null;
  session_expires_at_ms: string | null;
}

// Lock in the same order as account restrictions, child changes and issuance.
// Re-read every association, receipt, epoch and deadline after acquiring locks.
export async function liveGrant(client: PoolClient, options: DeviceDeliveryOptions, grantId: string) {
  const {
    rows: [hint],
  } = await client.query<{ parent_id: string; child_id: string }>(
    'SELECT parent_id,child_id FROM kidbot.device_grant WHERE id=$1',
    [grantId],
  );
  if (!hint) return null;
  await client.query('SELECT id FROM kidbot.parent_account WHERE id=$1 FOR UPDATE', [hint.parent_id]);
  await client.query('SELECT id FROM kidbot.child_profile WHERE parent_id=$1 AND id=$2 FOR UPDATE', [
    hint.parent_id,
    hint.child_id,
  ]);
  await client.query('SELECT id FROM kidbot.device_grant WHERE id=$1 FOR UPDATE', [grantId]);
  const time = options.now();
  const {
    rows: [row],
  } = await client.query<GrantRow>(
    `SELECT g.id,g.activation_id,g.device_id,g.parent_id,g.child_id,g.credential_digest,g.credential_revision,g.expires_at_ms,
       g.inactivity_expires_at_ms,g.security_epoch,c.preset,c.age_band,
       s.id AS session_id,s.credential_digest AS session_digest,s.expires_at_ms AS session_expires_at_ms
     FROM kidbot.device_grant g JOIN kidbot.parent_account p ON p.id=g.parent_id
     JOIN kidbot.child_profile c ON c.parent_id=p.id AND c.id=g.child_id
     JOIN kidbot.activation a ON a.id=g.activation_id
     JOIN LATERAL kidbot.effective_child_consent(p.id,c.id,'core_play',$2) e ON e.receipt_id=a.receipt_id
     LEFT JOIN kidbot.play_session s ON s.grant_id=g.id AND s.parent_id=p.id AND s.child_id=c.id
       AND s.state='active' AND s.grant_epoch=g.security_epoch AND s.child_epoch=c.security_epoch
       AND s.account_epoch=p.security_epoch AND s.core_consent_epoch=e.security_epoch
       AND s.issued_at_ms<=$2 AND s.expires_at_ms>$2
     WHERE g.id=$1 AND g.state='active' AND c.state='active' AND p.state='active'
       AND g.account_epoch=p.security_epoch AND g.child_epoch=c.security_epoch AND g.core_consent_epoch=e.security_epoch
       AND g.issued_at_ms<=$2 AND g.expires_at_ms>$2 AND g.inactivity_expires_at_ms>$2`,
    [grantId, time],
  );
  return row ?? null;
}

interface DeliveryRow {
  grant_id: string;
  session_id: string;
  request_key: string;
  prior_version: string;
  confirmation_digest: Buffer | null;
  retry_until_ms: string;
  envelope: string | null;
}
type DeliveryKind = 'activation' | 'renewal';
export async function findDelivery(client: PoolClient, kind: DeliveryKind, spent: Buffer) {
  const result = await client.query<DeliveryRow>(
    `SELECT grant_id,session_id,request_key,prior_version,confirmation_digest,retry_until_ms,envelope
     FROM kidbot.device_delivery WHERE kind=$1 AND spent_digest=$2`,
    [kind, spent],
  );
  return result.rows[0] ?? null;
}
export async function remember(
  client: PoolClient,
  options: DeviceDeliveryOptions,
  kind: DeliveryKind,
  spent: Buffer,
  proof: Buffer | null,
  key: string,
  priorVersion: number,
  grantId: string,
  sessionId: string,
  value: DeliveredCredentials,
) {
  const until = options.now() + retryMs;
  await client.query(
    `INSERT INTO kidbot.device_delivery(kind,spent_digest,confirmation_digest,request_key,prior_version,
    grant_id,session_id,retry_until_ms,forget_at_ms,envelope) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      kind,
      spent,
      proof,
      key,
      priorVersion,
      grantId,
      sessionId,
      until,
      kind === 'activation' ? until : Math.max(until, value.grantExpiresAtMs),
      await sealDelivery(options, [kind, grantId, sessionId, key].join('/'), value),
    ],
  );
}
export async function replay(
  options: DeviceDeliveryOptions,
  kind: DeliveryKind,
  delivery: DeliveryRow,
  grant: GrantRow,
  version: number,
  key: string,
) {
  if (
    !delivery.envelope ||
    delivery.request_key !== key ||
    Number(delivery.prior_version) !== version ||
    Number(delivery.retry_until_ms) <= options.now() ||
    delivery.session_id !== grant.session_id
  )
    return null;
  const value = await openDelivery(
    options,
    [kind, grant.id, delivery.session_id, key].join('/'),
    delivery.envelope,
  );
  if (
    !grant.credential_digest.equals(digest(options, 'device', value.device)) ||
    !grant.session_digest?.equals(digest(options, 'session', value.session))
  )
    return null;
  return value;
}
