import { createHash } from 'node:crypto';
import { createLocalJWKSet, jwtVerify, type JWK } from 'jose';
import { z } from 'zod';
import type { Pool } from 'pg';
import { ControlError } from './controlHttp.js';
import { withControlTransaction } from './controlStore.js';

export const purpose = z.enum(['core_play','metadata_history','microphone_input','speech_playback']);
export const purposeChoices = z.array(purpose).min(1).max(4)
  .refine(values => values.includes('core_play') && new Set(values).size === values.length);
const receipt = z.object({
  iss:z.string(), aud:z.string(), jti:z.string().min(1).max(255), iat:z.number().int(), exp:z.number().int(),
  parentId:z.string().uuid(), attemptId:z.string().uuid(), noticeId:z.string().uuid(),
  correlation:z.string().min(1).max(255), methodVersion:z.string().min(1).max(128),
  digest:z.string().regex(/^[0-9a-f]{64}$/), purposes:purposeChoices, relationship:z.boolean(),
  verifiedAtMs:z.number().int().nonnegative().safe(),
  result:z.enum(['verified','rejected']), validUntilMs:z.number().int().nonnegative().safe().nullable()
}).strict();

export interface VerifierTrust { issuer: string; audience: string; keys: readonly JWK[] }

/** Pins are supplied by the operator. Headers in a receipt cannot select a remote key source. */
export async function createReceiptVerifier(trust: VerifierTrust) {
  if (new URL(trust.issuer).protocol !== 'https:' || !trust.audience || !trust.keys.length ||
    trust.keys.some(k => k.alg !== 'ES256' || k.kty !== 'EC' || k.crv !== 'P-256' ||
      !k.kid || k.d !== undefined || k.use !== 'sig') ||
    new Set(trust.keys.map(k => k.kid)).size !== trust.keys.length) {
    throw new Error('Invalid verifier trust configuration');
  }
  const keys = createLocalJWKSet({keys:[...trust.keys]});
  return async (raw: string, nowMs: number) => {
    try {
      if (!Number.isSafeInteger(nowMs) || !raw || raw.length > 16384) throw new Error();
      const {payload,protectedHeader} = await jwtVerify(raw,keys,{issuer:trust.issuer,
        audience:trust.audience,algorithms:['ES256'],typ:'kidbot-consent+jwt',currentDate:new Date(nowMs),
        requiredClaims:['iat','exp','jti']});
      const claims = receipt.parse(payload);
      if (!protectedHeader.kid || claims.aud !== trust.audience ||
        Math.floor(claims.verifiedAtMs/1000) !== claims.iat ||
        Math.abs(nowMs - claims.verifiedAtMs) > 300000 || claims.exp <= claims.iat ||
        claims.exp - claims.iat > 300 || (!claims.relationship && claims.result==='verified') ||
        (claims.validUntilMs !== null && claims.validUntilMs <= nowMs)) throw new Error();
      return {...claims,keyId:protectedHeader.kid,evidenceDigest:createHash('sha256').update(raw).digest()};
    } catch {
      throw new ControlError(403,'invalid_receipt');
    }
  };
}

export type VerifyReceipt = Awaited<ReturnType<typeof createReceiptVerifier>>;

export async function ingestReceipt(pool: Pool, verify: VerifyReceipt, raw: string, clock: () => number) {
  const claims = await verify(raw,clock());
  await withControlTransaction(pool, async client => {
    await client.query('SELECT id FROM kidbot.parent_account WHERE id=$1 FOR UPDATE',[claims.parentId]);
    const result = await client.query(`SELECT 1 FROM kidbot.consent_attempt a
      JOIN kidbot.notice_version n ON n.id=a.notice_id
      WHERE a.id=$1 AND a.parent_id=$2 AND a.notice_id=$3 AND a.correlation=$4
      AND a.method_version=$5 AND encode(n.content_digest,'hex')=$6
      AND a.purposes @> $7::text[] AND a.purposes <@ $7::text[]`,
    [claims.attemptId,claims.parentId,claims.noticeId,claims.correlation,claims.methodVersion,
      claims.digest,claims.purposes]);
    const nowMs = clock();
    if (!result.rowCount || claims.exp*1000 <= nowMs ||
      Math.abs(nowMs - claims.iat*1000) > 300000) throw new ControlError(403,'invalid_receipt');
    try {
      await client.query('SELECT kidbot.settle_consent($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
        [claims.attemptId,claims.parentId,claims.noticeId,claims.iss,claims.correlation,claims.jti,
          claims.result,claims.keyId,claims.evidenceDigest,claims.verifiedAtMs,claims.validUntilMs,nowMs]);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error &&
        ['P0001','23505','23514','23503'].includes(String(error.code))) throw new ControlError(409,'receipt_conflict');
      throw error;
    }
  });
}
