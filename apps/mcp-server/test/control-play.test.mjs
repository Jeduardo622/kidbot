import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import express from 'express';
import { withControlDatabase } from './support/control-database.mjs';
import { createControlFamily } from './support/control-account-fixture.mjs';
import { prepareDeviceApproval } from './support/control-device-fixture.mjs';
import { confirmApprovedDevice } from '../src/auth/deviceConfirmation.ts';
import { deviceCookies, digest } from '../src/auth/deviceRoutesSecurity.ts';
import { createPlayRuntime, requiredStages, syntheticPlayTargets } from '../src/auth/activatedPlay.ts';
import { createActivatedAgentRouter } from '../../agent-service/src/activatedAgent.ts';
import { controlErrorHandler } from '../src/auth/controlHttp.ts';

test('provider admission covers the exact moderation and generation stages of every activity', () => {
  const core = ['execute', 'moderate-text', 'generate-text'];
  assert.deepEqual(requiredStages('voice', 'openai'), core);
  assert.deepEqual(requiredStages('science', 'openai'), core);
  assert.deepEqual(requiredStages('coloring', 'openai'), [...core, 'moderate-image']);
  assert.deepEqual(requiredStages('story', 'openai'), [...core, 'generate-image', 'moderate-image', 'asset']);
});
const listen = async (app) => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
};
test('activated BFF and private agent admit an owned assignment, recheck policy and deny cross-device result delivery', () =>
  withControlDatabase(async ({ first, second }) => {
    let timestamp = 100000;
    const pairing = {
      pool: first,
      now: () => timestamp,
      keys: { digest: randomBytes(32), envelope: randomBytes(32) },
      canBootstrap: async () => true,
      allowRenewal: async () => true,
    };
    const family = await createControlFamily(first, { purposes: ['core_play', 'metadata_history'] });
    async function cookies() {
      const prepared = await prepareDeviceApproval(first, family);
      const issued = await confirmApprovedDevice(
        { ...pairing, authorizeDelivery: async () => {} },
        {
          bootstrapDigest: prepared.bootstrapDigest,
          confirmationDigest: prepared.confirmationDigest,
          expectedVersion: 2,
          requestKey: randomUUID(),
        },
      );
      assert(issued);
      return {
        cookie:
          deviceCookies.device + '=' + issued.device + '; ' + deviceCookies.session + '=' + issued.session,
        view: digest(pairing, 'display-scope', issued.grantId).toString('base64url'),
      };
    }
    const device = await cookies(),
      other = await cookies();
    const server = express(),
      agent = express();
    const bff = await listen(server),
      agentServer = await listen(agent);
    const serviceToken = randomBytes(32).toString('hex');
    const targets = syntheticPlayTargets();
    const runtime = createPlayRuntime({
      pool: first,
      now: () => timestamp,
      pairing,
      agentOrigin: agentServer.origin,
      serviceToken,
      attestStoreReady: async () => true,
      digestKey: randomBytes(32),
      targets,
      mode: 'synthetic',
    });
    let agentCalls = 0;
    let testExecution;
    agent.use(
      '/internal/execute-job',
      (req, res, next) => {
        agentCalls++;
        if (testExecution) void testExecution(req, res).catch(next);
        else next();
      },
      createActivatedAgentRouter({ mode: 'synthetic', authorityOrigin: bff.origin, serviceToken }),
    );
    server.use('/api/v1/play', runtime.playRouter);
    server.use('/internal/control-jobs', runtime.internalRouter);
    server.use(controlErrorHandler);
    const request = (path, body, cookie = device, key = randomUUID()) =>
      fetch(bff.origin + '/api/v1/play/' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          cookie: cookie?.cookie ?? '',
          'x-kidbot-view': cookie?.view ?? '',
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const input = { activity: 'voice', input: { persona: 'robot', text: 'Tell me a moon story' } };
    try {
      assert.equal((await request('jobs', input)).status, 503);
      assert.equal(agentCalls, 0);
      await first.query(
        'insert into kidbot.retention_policy(notice_id,valid_from_ms,valid_until_ms,evidence_digest) values($1,0,900000,$2)',
        [family.noticeId, randomBytes(32)],
      );
      for (const [stage, t] of Object.entries(targets)) {
        await first.query(
          `insert into kidbot.processor_approval
          (notice_id,purpose,processor,project,endpoint,model,modality,evidence_digest,effective_at_ms,expires_at_ms)
          values($1,$2,$3,$4,$5,$6,$7,$8,0,900000) on conflict do nothing`,
          [
            family.noticeId,
            stage === 'history' ? 'metadata_history' : 'core_play',
            t.processor,
            t.project,
            t.endpoint,
            t.model,
            t.modality,
            randomBytes(32),
          ],
        );
      }
      assert.equal(
        (await request('jobs', { ...input, input: { ...input.input, ageBand: '10-12' } })).status,
        400,
      );
      assert.equal((await request('jobs', input, null)).status, 403);
      assert.equal((await request('jobs', input, { ...other, view: device.view })).status, 403);
      assert.equal(agentCalls, 0);
      const key = randomUUID();
      const accepted = await request('jobs', input, device, key);
      assert.equal(accepted.status, 202);
      const { id } = await accepted.json();
      await runtime.whenIdle();
      const result = await request('jobs/' + id);
      assert.equal(result.status, 200);
      assert.equal((await result.json()).result.blocked, false);
      assert.equal((await request('jobs/' + id, undefined, other)).status, 404);
      assert.equal((await (await request('jobs', input, device, key)).json()).id, id);
      await runtime.whenIdle();
      assert.equal(agentCalls, 1);
      assert.equal((await second.query('select count(*) from kidbot.history_event')).rows[0].count, '1');
      for (const input of [
        { activity: 'story', input: { theme: 'A moon picnic', panels: 2 } },
        { activity: 'science', input: { topic: 'Rain clouds' } },
        { activity: 'coloring', input: { scene: 'Moon garden' } },
      ]) {
        const admitted = await request('jobs', input);
        assert.equal(admitted.status, 202);
        await runtime.whenIdle();
        const state = await (await request('jobs/' + (await admitted.json()).id)).json();
        assert.equal(state.state, 'completed');
      }
      // Use an owned agent adapter to exercise the private PNG transfer and a
      // deterministic pause before output commit. All BFF calls and storage are real.
      let hold;
      let blocked;
      const waitForRelease = new Promise((resolve) => {
        hold = resolve;
      });
      const pauseReached = new Promise((resolve) => {
        blocked = resolve;
      });
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJgAAAABJRU5ErkJggg==',
        'base64',
      );
      let assetId;
      let pause = false;
      testExecution = async (req, res) => {
        const headers = {
          authorization: req.get('authorization'),
          'x-kidbot-job': req.get('x-kidbot-job'),
          'content-type': 'application/json',
        };
        const check = (stage, body) =>
          fetch(bff.origin + '/internal/control-jobs/' + stage, {
            method: 'POST',
            headers,
            body: body ? JSON.stringify(body) : undefined,
          });
        if ((await check('claim')).status !== 200) {
          res.sendStatus(403);
          return;
        }
        if (pause) {
          blocked();
          await waitForRelease;
        }
        const uploaded = await check('asset', { pngBase64: png.toString('base64') });
        if (!uploaded.ok) {
          res.sendStatus(403);
          return;
        }
        assetId = (await uploaded.json()).assetId;
        res.json({
          blocked: false,
          theme: 'Synthetic moon',
          panels: [
            {
              title: 'Moon',
              caption: 'Look!',
              imagePrompt: 'A moon',
              imageUrl: '/api/v1/play/assets/' + assetId,
            },
          ],
        });
      };
      const art = { activity: 'story', input: { theme: 'A moon garden', panels: 2 } };
      assert.equal((await request('jobs', art)).status, 202);
      await runtime.whenIdle();
      assert.deepEqual(Buffer.from(await (await request('assets/' + assetId)).arrayBuffer()), png);
      assert.equal((await request('assets/' + assetId, undefined, other)).status, 404);
      pause = true;
      const late = await (await request('jobs', art)).json();
      await pauseReached;
      await second.query("update kidbot.processor_approval set revoked_at_ms=$1 where endpoint='execute'", [
        ++timestamp,
      ]);
      await second.query(
        `insert into kidbot.processor_approval
        (notice_id,purpose,processor,project,endpoint,model,modality,evidence_digest,effective_at_ms,expires_at_ms)
        select notice_id,purpose,processor,project,endpoint,model,modality,evidence_digest,$1,expires_at_ms
        from kidbot.processor_approval where endpoint='execute' and revoked_at_ms=$1`,
        [timestamp],
      );
      hold();
      await runtime.whenIdle();
      assert.equal((await second.query('select count(*) from kidbot.private_asset')).rows[0].count, '1');
      assert.equal(
        (await second.query('select count(*) from kidbot.job_result where job_id=$1', [late.id])).rows[0]
          .count,
        '0',
      );
      assert.equal((await request('assets/' + assetId)).status, 403);
      assert.equal((await request('jobs/' + id)).status, 403, 'reapproval cannot resurrect a job');
      await second.query("select kidbot.withdraw_child_purpose($1,$2,'core_play',1,$3)", [
        family.parentId,
        family.childId,
        ++timestamp,
      ]);
      assert((await request('jobs/' + id)).status >= 400);
      assert((await request('jobs', input)).status >= 400);
      assert.equal(agentCalls, 6);
    } finally {
      await runtime.close();
      await Promise.all([bff.stop(), agentServer.stop()]);
    }
  }));
