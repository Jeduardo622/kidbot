import assert from 'node:assert/strict';
import test from 'node:test';
import { get } from 'node:http';
import { withControlStack } from './support/control-stack.mjs';
import { createFirstPartyApps } from '../src/auth/firstParty.ts';

test('hosted family installation cannot mount test services even with loopback endpoints', () => {
  const arg = {
    consent: { parentOrigin: 'http://parent.localhost', playOrigin: 'http://play.localhost' },
    work: { mode: 'synthetic' },
  };
  const before = process.env.RAILWAY_SERVICE_ID;
  process.env.RAILWAY_SERVICE_ID = 'synthetic-host';
  try {
    assert.throws(() => createFirstPartyApps(arg), /Invalid first-party deployment origins/);
    assert.throws(
      () =>
        createFirstPartyApps({
          ...arg,
          consent: { parentOrigin: 'https://parent.invalid', playOrigin: 'https://play.invalid' },
          work: { mode: 'openai' },
        }),
      /awaiting approved/,
    );
  } finally {
    if (before === undefined) delete process.env.RAILWAY_SERVICE_ID;
    else process.env.RAILWAY_SERVICE_ID = before;
  }
});

test('restore quarantine blocks both family hosts and internal callbacks before request parsing', async () => {
  let release = true;
  const attest = async () => {
    if (release === null) throw new Error('Journal unavailable');
    return release;
  };
  await withControlStack(
    async ({ parentOrigin, playOrigin, internalOrigin }) => {
      const read = (origin) =>
        new Promise((resolve, reject) => {
          get(
            origin.replace(/(parent|play)\.localhost/, '127.0.0.1') + '/api/v1/site',
            { headers: { host: new URL(origin).host } },
            (response) => {
              response.resume();
              resolve(response.statusCode);
            },
          ).on('error', reject);
        });
      assert.equal(await read(parentOrigin), 200);
      for (const state of [false, null]) {
        release = state;
        for (const host of [parentOrigin, playOrigin]) assert.equal(await read(host), 503);
        const receipt = await fetch(internalOrigin + '/internal/consent-receipts', {
          method: 'POST',
          headers: { 'content-type': 'application/jwt' },
          body: 'invalid',
        });
        assert.equal(receipt.status, 503);
      }
      release = true;
      assert.equal(await read(playOrigin), 200);
    },
    { attestStoreReady: attest },
  );
});
