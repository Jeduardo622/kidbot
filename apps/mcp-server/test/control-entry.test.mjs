import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {withControlDatabase} from './support/control-database.mjs';
import {createControlFamily} from './support/control-account-fixture.mjs';
import {withControlTransaction} from '../src/auth/controlStore.ts';
import {digestHandle} from '../src/auth/parentIdentity.ts';
import {grantParentEntry, consumeParentEntry} from '../src/auth/parentEntry.ts';

test('a fresh parent UI may open only once following interactive login, and another parent cannot consume its permit',()=>
  withControlDatabase(async({first,second})=>{
    const a=await createControlFamily(first),b=await createControlFamily(second);
    const create=async p=>{
      const token=randomBytes(32).toString('base64url');
      const {rows:[session]}=await first.query(`INSERT INTO kidbot.parent_session(parent_id,token_hash,security_epoch,
        authenticated_at_ms,idle_expires_at_ms,expires_at_ms) VALUES ($1,$2,1,100000,200000,400000) RETURNING id`,[p.parentId,digestHandle(token)]);
      return {token,id:session.id};
    };
    const s=await create(a),other=await create(b);
    const permit=await withControlTransaction(first,c=>grantParentEntry(c,a.parentId,s.id,100000));
    const request=(token,entry)=>({headers:{cookie:'__Host-kb-parent='+token+'; __Host-kb-entry='+entry}});
    const consume=(req)=>withControlTransaction(second,c=>consumeParentEntry(c,req,()=>100100));
    assert.equal(await consume(request(other.token,permit)),false);
    assert.equal(await consume(request(s.token,permit)),true);
    assert.equal(await consume(request(s.token,permit)),false);
    const sessions=await first.query('SELECT id FROM kidbot.parent_session WHERE revoked_at_ms IS NULL AND id IN ($1,$2)',[s.id,other.id]);
    assert.equal(sessions.rowCount,0);
  }));
