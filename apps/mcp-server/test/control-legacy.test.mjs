import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { legacyMcpGate } from '../src/auth/legacyGate.ts';

test('production MCP refuses all origins and authority-shaped requests before parsing even invalid JSON', async () => {
  const old = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  let admitted = 0;
  const app = express();
  app.use('/mcp', legacyMcpGate, express.json(), (req, res) => {
    admitted++;
    res.sendStatus(200);
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    for (const extra of [{}, { Origin: 'https://other.invalid' }, { Authorization: 'Bearer synthetic' }]) {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...extra },
        body: '{',
      });
      assert.equal(response.status, 403);
    }
    process.env.NODE_ENV = 'test';
    process.env.RAILWAY_ENVIRONMENT_ID = 'synthetic-hosted-marker';
    try {
      assert.equal(
        (await fetch('http://127.0.0.1:' + server.address().port + '/mcp', { method: 'POST' })).status,
        403,
      );
    } finally {
      delete process.env.RAILWAY_ENVIRONMENT_ID;
    }
    assert.equal(admitted, 0);
  } finally {
    process.env.NODE_ENV = old;
    await new Promise((resolve) => server.close(resolve));
  }
});
