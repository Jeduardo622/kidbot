import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runProductionWidgetDistPreflight } from '../scripts/smoke-production-widget-dist-preflight.mjs';

const health = {
  ok: true,
  mode: 'dist',
  familyPlay: 'disabled',
  legacyWidget: 'retired',
  agentService: { productionReady: true,legacyImageStorage:'retired' },
  widgetArtifact: { distReady: true, productionReady: true },
};
const html = '<main data-kidbot-mode="activation-required">Ask a grown-up for setup.</main>';
const privacy = { 'permissions-policy': 'microphone=(), camera=()', 'cache-control': 'no-store' };
const run = (override = {}) => {
  const seen = [];
  return runProductionWidgetDistPreflight({
    mcpBaseUrl: 'https://example.test/mcp',
    fetchImpl: async (url, options) => {
      const path = new URL(url).pathname;
      seen.push(path);
      assert.equal(options.redirect, 'error');
      if (path === '/healthz') return Response.json({ ...health, ...override.health });
      if (path === '/widget/' || path === '/widget/index.html')
        return new Response(override.html ?? html, { headers: override.privacy ?? privacy });
      if (path === '/widget/kidbot-fallback.js')
        return new Response(null, { status: override.bundle ?? 410 });
      assert.equal(path, '/mcp');
      assert.equal(options.method, 'POST');
      assert.equal(options.body, undefined);
      assert.equal(options.headers, undefined);
      return Response.json(
        { error: { code: 'first_party_activation_required' } },
        { status: override.mcp ?? 403 },
      );
    },
  }).then((result) => ({ result, seen }));
};

test('deployment probe verifies retirement including no-Origin MCP without dispatching content', async () => {
  const { result, seen } = await run();
  assert.equal(result.health.familyPlay, 'disabled');
  assert.deepEqual(seen, [
    '/healthz',
    '/widget/',
    '/widget/index.html',
    '/widget/kidbot-fallback.js',
    '/mcp',
  ]);
});
test('live or ambiguous surfaces fail deployment verification', async () => {
  for (const override of [
    { health: { familyPlay: 'enabled' } },
    { health: { legacyWidget: undefined } },
    { health: { mode: 'fallback' } },
    { health: { agentService: { productionReady: false } } },
    { health: { widgetArtifact: { distReady: false } } },
    { html: '<main>missing marker</main>' },
    { html: html + '<script src="/assets/example.js"></script>' },
    { privacy: {} },
    { bundle: 200 },
    { mcp: 200 },
  ])
    await assert.rejects(run(override));
});
