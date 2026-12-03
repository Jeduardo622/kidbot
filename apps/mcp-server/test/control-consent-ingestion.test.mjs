import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import test from 'node:test';
import {exportJWK,generateKeyPair,SignJWT} from 'jose';
import {withControlDatabase} from './support/control-database.mjs';
import {createControlParent} from './support/control-account-fixture.mjs';
import {createReceiptVerifier,ingestReceipt} from '../src/auth/consentReceipts.ts';

test('signed receipt ingestion binds owner, notice digest, choices and method and survives two simultaneous deliveries',()=>
  withControlDatabase(async({first,second})=>{
    let ms=1800000000123;
    const parent=await createControlParent(first,{nowMs:ms});
    const siblingParent=await createControlParent(first,{nowMs:ms});
    const id=randomUUID(), correlation=randomUUID(), issuer='https://verifier.example.test';
    const {publicKey,privateKey}=await generateKeyPair('ES256',{extractable:true});
    const verify=await createReceiptVerifier({issuer,audience:'kidbot',keys:[
      {...await exportJWK(publicKey),alg:'ES256',use:'sig',kid:'verified-key'}]});
    const source={parentId:parent.parentId,attemptId:id,noticeId:parent.noticeId,methodVersion:'fixture-v1',correlation,
      digest:createHash('sha256').update('synthetic notice').digest('hex'),purposes:['core_play'],relationship:true,
      result:'verified',validUntilMs:null,verifiedAtMs:ms};
    const sign=(changes={},event=randomUUID())=>new SignJWT({...source,...changes})
      .setIssuer(issuer).setAudience('kidbot').setJti(event).setIssuedAt(Math.floor(ms/1000))
      .setExpirationTime(Math.floor(ms/1000)+300).setProtectedHeader({alg:'ES256',kid:'verified-key',typ:'kidbot-consent+jwt'}).sign(privateKey);
    await first.query(`INSERT INTO kidbot.consent_attempt
      (id,parent_id,parent_session_id,notice_id,purposes,verifier_issuer,correlation,method_version,account_epoch,
       consent_generation,notice_delivered_at_ms,accepted_at_ms,expires_at_ms)
      VALUES($1,$2,$3,$4,'{core_play}',$5,$6,'fixture-v1',1,1,$7,$7,$8)`,
      [id,parent.parentId,parent.parentSessionId,parent.noticeId,issuer,correlation,ms,ms+45000]);
    const settle=(pool,raw)=>ingestReceipt(pool,verify,raw,()=>ms);
    for(const changes of [{parentId:siblingParent.parentId},{attemptId:randomUUID()},{correlation:randomUUID()},
      {noticeId:randomUUID()},{digest:'0'.repeat(64)},{methodVersion:'replacement'}, {purposes:['core_play','metadata_history']}]) {
      await assert.rejects(settle(first,await sign(changes)));
    }
    assert.equal((await first.query('SELECT id FROM kidbot.verification_receipt')).rowCount,0);
    const event=randomUUID(),raw=await sign({},event);
    await Promise.all([settle(first,raw),settle(second,raw)]);
    assert.equal((await first.query('SELECT id FROM kidbot.verification_receipt')).rowCount,1);
    await assert.rejects(settle(second,await sign({result:'rejected'},event)));
    await first.query("UPDATE kidbot.parent_account SET state='deleting' WHERE id=$1",[parent.parentId]);
    await settle(second,raw); // prior receipt may be acknowledged but never re-applied
    assert.equal((await first.query('SELECT * FROM kidbot.current_account_receipts($1,$2)',[parent.parentId,ms])).rowCount,0);
    ms+=300001;
    await assert.rejects(settle(second,raw));
    assert.equal((await first.query('SELECT id FROM kidbot.child_profile')).rowCount,0);
  }));
