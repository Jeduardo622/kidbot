import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import { controlBoundary } from '../src/auth/controlHttp.ts';

test('origin, host and body checks run before parent reads and mutations', async () => {
  const app = express();
  let requests = 0;
  const server = app.listen(0, '127.0.0.1');
  await once(server,'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  app.use(controlBoundary(origin));
  app.use((_req,res) => { requests++; res.status(204).end(); });
  try {
    for (const headers of [{}, { origin: 'https://play.invalid' },
      {origin, 'content-type':'text/plain'}]) {
      const result = await fetch(origin+'/api/v1/parent/children', {
        method:'POST', headers:{'content-type':'application/json', ...headers}, body:'{}'
      });
      assert.ok([403,415].includes(result.status));
      assert.equal(result.headers.get('cache-control'),'no-store');
    }
    const spoofedHost = await new Promise((resolve,reject) => {
      const req = http.request(origin+'/api/v1/parent/children',{method:'POST',
        headers:{host:'play.invalid',origin,'content-type':'application/json'}},res => {
        res.resume(); resolve(res.statusCode);
      });
      req.on('error',reject);
      req.end('{}');
    });
    assert.equal(spoofedHost,403);
    for (const headers of [{'sec-fetch-mode':'navigate'}, {'sec-fetch-dest':'document'},
      {'sec-fetch-site':'cross-site'}, {'accept':'text/html,application/xhtml+xml'}]) {
      const result = await new Promise((resolve,reject)=>{
        http.get(origin+'/api/v1/parent/devices',{headers},res=>{
          res.resume();resolve(res.statusCode);
        }).on('error',reject);
      });
      assert.equal(result,403);
    }
    assert.equal(requests,0);
    assert.equal((await fetch(origin+'/api/v1/parent/children', {
      method:'POST', headers:{origin,'content-type':'application/json'}, body:'{}'
    })).status,204);
    assert.equal(requests,1);
  } finally { server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); }
});
