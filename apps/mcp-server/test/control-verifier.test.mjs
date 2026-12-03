import assert from 'node:assert/strict';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createReceiptVerifier } from '../src/auth/consentReceipts.ts';

test('receipt decoder requires a pinned signing key, current timestamp, audience and explicit purpose choices', async () => {
  const {publicKey, privateKey} = await generateKeyPair('ES256');
  const foreign = await generateKeyPair('ES256');
  const issuer='https://verifier.example.test';
  const nowMs=1800000000000;
  const verifier=await createReceiptVerifier({issuer, audience:'kidbot-consent', keys:[
    {...await exportJWK(publicKey),kid:'active-key',alg:'ES256',use:'sig'}
  ]});
  const claims={parentId:crypto.randomUUID(),attemptId:crypto.randomUUID(),noticeId:crypto.randomUUID(),
    correlation:crypto.randomUUID(),methodVersion:'reviewed-form-v1',purposes:['core_play'],
    digest:'d'.repeat(64),relationship:true,result:'verified',verifiedAtMs:nowMs,validUntilMs:null};
  const sign = (changes={},key=privateKey,kid='active-key') => new SignJWT({...claims,iss:issuer,
    aud:'kidbot-consent',jti:crypto.randomUUID(),iat:nowMs/1000, exp:nowMs/1000+300,...changes})
    .setProtectedHeader({alg:'ES256',kid,typ:'kidbot-consent+jwt'}).sign(key);
  assert.equal((await verifier(await sign(),nowMs)).parentId,claims.parentId);
  for (const token of [await sign({},foreign.privateKey),await sign({},privateKey,'untrusted'),
    await sign({iat:nowMs/1000-301}),await sign({exp:nowMs/1000}),await sign({aud:'other'}),
    await sign({relationship:false}),await sign({purposes:['metadata_history']})]) {
    await assert.rejects(verifier(token,nowMs));
  }
});
