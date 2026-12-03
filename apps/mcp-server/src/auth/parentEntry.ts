import { randomBytes } from 'node:crypto';
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import { digestHandle, readCookie, requireParent } from './parentIdentity.js';

export const entryCookie='__Host-kb-entry';

/** Issued only at an interactive identity callback. Fresh page entry cannot reuse a dormant admin session. */
export async function grantParentEntry(client:PoolClient,parentId:string,sessionId:string,now:number) {
  const handle=randomBytes(32).toString('base64url');
  await client.query(`INSERT INTO kidbot.parent_entry(parent_id,session_id,permit_hash,issued_at_ms,expires_at_ms)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT(session_id) DO UPDATE SET permit_hash=EXCLUDED.permit_hash,
    issued_at_ms=EXCLUDED.issued_at_ms,expires_at_ms=EXCLUDED.expires_at_ms`,
    [parentId,sessionId,digestHandle(handle),now,now+120000]);
  return handle;
}

export async function consumeParentEntry(client:PoolClient,req:Request,clock:()=>number):Promise<boolean> {
  const p=await requireParent(client,req,clock);
  const handle=readCookie(req,entryCookie);
  const now=clock();
  if(handle && /^[A-Za-z0-9_-]{43}$/.test(handle)) {
    const consumed=await client.query(`DELETE FROM kidbot.parent_entry WHERE parent_id=$1 AND session_id=$2
      AND permit_hash=$3 AND issued_at_ms<=$4 AND expires_at_ms>$4`,[p.parentId,p.sessionId,digestHandle(handle),now]);
    if(consumed.rowCount===1)return true;
  }
  await client.query('UPDATE kidbot.parent_session SET revoked_at_ms=$2 WHERE id=$1 AND revoked_at_ms IS NULL',[p.sessionId,now]);
  return false; // Commit the lock even though the caller responds 401.
}
