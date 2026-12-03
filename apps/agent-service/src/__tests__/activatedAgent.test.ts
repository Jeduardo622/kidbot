import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import OpenAI from 'openai';
import { createOpenAIProvider, ProviderUnavailableError } from '../provider.js';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createActivatedAgentRouter, legacyAgentGate } from '../activatedAgent.js';

const token = 'synthetic-internal-service-token-for-test-only';
const ticket = 'a'.repeat(43);
const listen = async (app: express.Express) => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  return { server, origin: 'http://127.0.0.1:' + (server.address() as AddressInfo).port };
};
describe('private job execution', () => {
  const servers: Server[] = [];
  let base: string;
  let authorizeCount = 0;
  let permitted = false;
  beforeAll(async () => {
    const control = express();
    control.post('/internal/control-jobs/:stage', (req, res) => {
      authorizeCount++;
      if (
        !permitted ||
        req.header('x-kidbot-job') !== ticket ||
        req.header('authorization') !== 'Bearer ' + token
      ) {
        res.sendStatus(403);
        return;
      }
      res.json(
        req.params.stage === 'claim'
          ? { activity: 'voice', ageBand: '4-6', input: { text: 'A moon story please', persona: 'robot' } }
          : { allowed: true },
      );
    });
    const upstream = await listen(control);
    servers.push(upstream.server);
    const app = express();
    app.use(
      '/internal/execute-job',
      createActivatedAgentRouter({
        authorityOrigin: upstream.origin,
        serviceToken: token,
        mode: 'synthetic',
      }),
    );
    const child = await listen(app);
    servers.push(child.server);
    base = child.origin;
  });
  afterAll(async () => {
    await Promise.all(servers.map((server) => new Promise<void>((r) => server.close(() => r()))));
  });
  it('rejects a service token alone without acquiring input', async () => {
    const res = await fetch(base + '/internal/execute-job', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token },
    });
    expect(res.status).toBe(403);
    expect(authorizeCount).toBe(0);
  });
  it('refuses stale assignments and obtains input only from the control service', async () => {
    const headers = { authorization: 'Bearer ' + token, 'x-kidbot-job': ticket };
    const denied = await fetch(base + '/internal/execute-job', { method: 'POST', headers });
    expect(denied.status).toBe(403);
    permitted = true;
    const accepted = await fetch(base + '/internal/execute-job', { method: 'POST', headers });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ blocked: false, persona: 'robot' });
  });
  it('rechecks every provider retry and fails closed on logging configuration', async () => {
    const send = vi
      .spyOn(OpenAI.prototype, 'fetchWithTimeout')
      .mockRejectedValue(new Error('synthetic lost response'));
    vi.stubEnv('PROVIDER_RETRIES', '1');
    vi.stubEnv('DEBUG', 'false');
    let checks = 0;
    const guard = {
      project: 'synthetic-test-project',
      signal: new AbortController().signal,
      check: async () => {
        if (++checks > 1) throw new ProviderUnavailableError();
      },
    };
    try {
      const provider = createOpenAIProvider('owned-synthetic-key', guard);
      await expect(
        provider!.generateText({ task: 'voice', system: 'synthetic test', user: 'synthetic test' }),
      ).rejects.toThrow();
      expect(checks).toBe(2);
      expect(send).toHaveBeenCalledTimes(1);
      vi.stubEnv('DEBUG', 'true');
      expect(() => createOpenAIProvider('owned-synthetic-key', guard)).toThrow();
    } finally {
      send.mockRestore();
      vi.unstubAllEnvs();
    }
  });
  it('denies legacy direct routes in production and rejects local synthetic setup', () => {
    let status = 0;
    const old = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() =>
        createActivatedAgentRouter({
          authorityOrigin: 'http://127.0.0.1',
          serviceToken: token,
          mode: 'synthetic',
        }),
      ).toThrow();
      const response = {
        status: (s: number) => {
          status = s;
          return response;
        },
        json: () => {},
      };
      legacyAgentGate({} as express.Request, response as unknown as express.Response, () => {
        throw new Error('legacy admitted');
      });
      expect(status).toBe(403);
    } finally {
      process.env.NODE_ENV = old;
    }
  });
});
