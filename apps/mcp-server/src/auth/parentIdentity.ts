import { createHash } from 'node:crypto';
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import { ControlError } from './controlHttp.js';

export const parentCookie = '__Host-kb-parent';
export const actionCookie = '__Host-kb-action';
export const recoveryCookie = '__Host-kb-recovery';
export const loginCookie = '__Host-kb-login';
export const digestHandle = (value: string): Buffer => createHash('sha256').update(value).digest();
export type ActionPart = string | number | boolean | null;
export type TrustedClock = number | (() => number);
const at = (clock: TrustedClock): number => (typeof clock === 'number' ? clock : clock());
export const actionDigest = (action: string, parts: readonly ActionPart[]): Buffer =>
  digestHandle(JSON.stringify([action, ...parts]));

// Reject duplicate cookies. Different frameworks/proxies can otherwise choose different principals.
export function readCookie(req: Request, name: string): string | null {
  const fields = (req.headers.cookie ?? '')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.startsWith(name + '='));
  return fields.length === 1 ? fields[0]!.slice(name.length + 1) : null;
}

export interface ParentContext {
  parentId: string;
  sessionId: string;
  version: number;
  sharedDevice: boolean;
  expiresAtMs: number;
}

export async function requireParent(
  client: PoolClient,
  req: Request,
  clock: TrustedClock,
): Promise<ParentContext> {
  const handle = readCookie(req, parentCookie);
  if (!handle || !/^[A-Za-z0-9_-]{43}$/.test(handle)) throw new ControlError(401, 'authentication_required');
  const digest = digestHandle(handle);
  const {
    rows: [parent],
  } = await client.query(
    `SELECT p.id,p.version,p.state,p.security_epoch FROM kidbot.parent_account p
       JOIN kidbot.parent_session s ON s.parent_id=p.id WHERE s.token_hash=$1 FOR UPDATE OF p`,
    [digest],
  );
  if (!parent || parent.state !== 'active') throw new ControlError(401, 'authentication_required');
  const {
    rows: [session],
  } = await client.query(
    'SELECT * FROM kidbot.parent_session WHERE parent_id=$1 AND token_hash=$2 FOR UPDATE',
    [parent.id, digest],
  );
  const now = at(clock);
  if (
    !session ||
    session.revoked_at_ms !== null ||
    parent.security_epoch !== session.security_epoch ||
    !Number.isSafeInteger(now) ||
    now < Number(session.authenticated_at_ms) ||
    now >= Math.min(Number(session.idle_expires_at_ms), Number(session.expires_at_ms))
  ) {
    throw new ControlError(401, 'session_expired');
  }
  const idle = session.shared_device ? 5 * 60_000 : 30 * 60_000;
  await client.query(
    'UPDATE kidbot.parent_session SET idle_expires_at_ms=least(expires_at_ms,$2) WHERE id=$1',
    [session.id, now + idle],
  );
  return {
    parentId: parent.id,
    sessionId: session.id,
    version: Number(parent.version),
    sharedDevice: session.shared_device,
    expiresAtMs: Math.min(Number(session.expires_at_ms), now + idle),
  };
}

export async function consumeParentAction(
  client: PoolClient,
  req: Request,
  parent: ParentContext,
  action: string,
  parts: readonly ActionPart[],
  clock: TrustedClock,
): Promise<void> {
  const proof = readCookie(req, actionCookie);
  if (!proof || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(proof)) {
    throw new ControlError(403, 'reauthentication_required');
  }
  try {
    await client.query('SELECT kidbot.consume_action_proof($1,$2,$3,$4,$5,$6)', [
      parent.parentId,
      parent.sessionId,
      proof,
      action,
      actionDigest(action, parts),
      at(clock),
    ]);
  } catch (error) {
    if ((error as { code?: string }).code === 'P0001')
      throw new ControlError(403, 'reauthentication_required');
    throw error;
  }
}
