#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

const trimValue = (value) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

export const normalizeMcpBaseUrl = (value) => {
  const raw = trimValue(value);
  if (!raw) {
    throw new Error('KIDBOT_REMOTE_MCP_URL is required for production widget dist preflight.');
  }
  try {
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname.replace(/\/mcp\/?$/, '').replace(/\/$/, '')}`;
  } catch {
    throw new Error('MCP base URL must be a valid URL.');
  }
};

const parseArgs = (argv) => {
  const options = {
    mcpBaseUrl: process.env.KIDBOT_REMOTE_MCP_URL,
    timeoutMs: 30000,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mcp-url') {
      options.mcpBaseUrl = argv[++i] ?? options.mcpBaseUrl;
    } else if (arg === '--timeout-ms') {
      options.timeoutMs = Number(argv[++i] ?? options.timeoutMs);
    } else if (arg === '--') {
      continue;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1000) {
    throw new Error('--timeout-ms must be an integer of at least 1000.');
  }

  return {
    ...options,
    mcpBaseUrl: normalizeMcpBaseUrl(options.mcpBaseUrl),
  };
};

// Empty requests exercise the retired surfaces without carrying a child prompt,
// parent session, service token or generation arguments.
export const runProductionWidgetDistPreflight = async ({
  fetchImpl = fetch, mcpBaseUrl = process.env.KIDBOT_REMOTE_MCP_URL, timeoutMs = 30000,
} = {}) => {
  const base = normalizeMcpBaseUrl(mcpBaseUrl);
  const probe = (path, method = 'GET') => fetchImpl(base + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
  });
  const healthResponse = await probe('/healthz');
  if (!healthResponse.ok) throw new Error('Health endpoint unavailable.');
  const health = await healthResponse.json();
  if (health.ok !== true || health.mode !== 'dist' || health.familyPlay !== 'disabled' ||
      health.legacyWidget !== 'retired' || health.agentService?.productionReady !== true ||
      health.agentService?.legacyImageStorage !== 'retired' ||
      health.widgetArtifact?.distReady !== true || health.widgetArtifact?.productionReady !== true) {
    throw new Error('Service, artifact or family release controls are not ready.');
  }
  for (const path of ['/widget/', '/widget/index.html']) {
    const response = await probe(path);
    const html = await response.text();
    if (response.status !== 200 || !/<main\s+data-kidbot-mode="activation-required"/i.test(html) ||
        /<(?:script|iframe|input|form|object|embed|link)\b|\bon\w+\s*=/i.test(html) ||
        !/microphone=\(\)/i.test(response.headers.get('permissions-policy') ?? '') ||
        !/\bno-store\b/i.test(response.headers.get('cache-control') ?? '')) {
      throw new Error('Retired widget content or privacy headers failed verification.');
    }
  }
  if ((await probe('/widget/kidbot-fallback.js')).status !== 410) throw new Error('Legacy widget bundle remains reachable.');
  const mcp = await probe('/mcp', 'POST');
  if (mcp.status !== 403 || (await mcp.json()).error?.code !== 'first_party_activation_required') {
    throw new Error('Legacy MCP denied posture is missing.');
  }
  return {ok: true, health: {mode: health.mode, familyPlay: health.familyPlay, legacyWidget: health.legacyWidget}};
};

export const runRetirementCli = async () => {
  const options = parseArgs(process.argv.slice(2));
  const result = await runProductionWidgetDistPreflight(options);
  console.log(JSON.stringify(result, null, 2));
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  runRetirementCli().catch((error) => {
    console.error(
      JSON.stringify(
        {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        },
        null,
        2,
      ),
    );
    process.exit(1);
  });
}
