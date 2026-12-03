import 'dotenv/config';
import cors from 'cors';
import express from 'express';
import { readFileSync, existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { registerAppResource, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { asyncRoute } from './async-route.js';
import { mcpConfig } from './config.js';
import { parentProfileStore, registerTools, requestControlStore } from './tools.js';
import type { Mode } from './types.js';
import { createWidgetResourceMeta, widgetResourceUri } from './widgetMetadata.js';
import { privacyPolicyHtml } from './privacyPolicy.js';
import { createOriginGuard } from './originGuard.js';
import { legacyMcpGate, legacyPrototypeEnabled, retiredWidget } from './auth/legacyGate.js';
import { resolveRelease } from './release.js';
import { createNetworkKey } from './requestControls.js';
import { inspectWidgetArtifact, renderWidgetDocument, resolveWidgetMode } from './widgetArtifact.js';
import {
  createDrainGuard,
  createServiceLifecycle,
  isAgentProductionReady,
  resolveHealthStatus,
} from './serviceLifecycle.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
let serviceLifecycle: ReturnType<typeof createServiceLifecycle> | undefined;
app.set('trust proxy', mcpConfig.trustProxy ? 1 : false);
app.use('/mcp', legacyMcpGate);
app.use('/widget',retiredWidget);
// No approved identity/verifier/processor installation exists on the legacy host.
app.use(['/api/v1','/internal/control-jobs','/internal/consent-receipts','/parent','/activate','/play'],(_req,res)=>{
  res.set('Cache-Control','no-store').status(503).json({error:{code:'setup_unavailable'}});
});
app.use(cors());

// Ahead of admission control: a refused origin must not spend a lease.
app.use('/mcp', createOriginGuard(mcpConfig.allowedOrigins));
app.use('/mcp', createDrainGuard(() => serviceLifecycle?.isDraining() === true));
app.use('/mcp', (req, res, next) => {
  const networkIdentity = req.ip ?? req.socket.remoteAddress ?? 'unknown';
  const secret = mcpConfig.serviceAuthToken ?? mcpConfig.parentAuthSecret ?? 'kidbot-local-control';
  const networkKey = createNetworkKey({ secret, networkIdentity });
  void requestControlStore.acquire({
    callerKey: networkKey,
    networkKey,
    cost: 1,
    limits: {
      ...mcpConfig.requestControlLimits,
      callerRequestsPerMinute: Number.MAX_SAFE_INTEGER,
      callerCostPerMinute: Number.MAX_SAFE_INTEGER,
      callerConcurrency: Number.MAX_SAFE_INTEGER,
    },
    scope: 'admission',
  }).then((lease) => {
    if (!lease.allowed) {
      res.status(429).json({
        jsonrpc: '2.0',
        error: { code: -32029, message: 'rate_limited', data: { retryAfterMs: lease.retryAfterMs } },
        id: null,
      });
      return;
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      void lease.release().catch(() => {
        // Lease expiry remains the fail-safe when cleanup fails.
      });
    };
    res.once('finish', release);
    res.once('close', release);
    res.once('error', release);
    next();
  }).catch(next);
});

app.use(express.json({ limit: '1mb' }));

const distDir = path.resolve(__dirname, '../../web-widget/dist');
const fallbackHtmlPath = path.join(distDir, 'kidbot-fallback.html');
const fallbackCssPath = path.join(distDir, 'kidbot-fallback.css');
const fallbackJsPath = path.join(distDir, 'kidbot-fallback.js');

const mcpRelease = resolveRelease();
const widgetArtifact = inspectWidgetArtifact(distDir);
const hasBundle = widgetArtifact.distReady;
const fallbackRequested = mcpConfig.fallbackMode;
const fallbackAvailable = widgetArtifact.fallbackReady;

const resolveFallbackHtml = (): string => {
  if (!fallbackAvailable) {
    return '<!doctype html><html><body><div id="kidbot-root">Fallback widget missing. Ensure apps/web-widget/dist/kidbot-fallback.html exists.</div></body></html>';
  }

  let html = readFileSync(fallbackHtmlPath, 'utf-8');
  if (existsSync(fallbackCssPath)) {
    const css = readFileSync(fallbackCssPath, 'utf-8');
    html = html.replace('<link rel="stylesheet" href="./kidbot-fallback.css" />', `<style>${css}</style>`);
  }
  if (existsSync(fallbackJsPath)) {
    const js = readFileSync(fallbackJsPath, 'utf-8');
    html = html.replace('<script src="./kidbot-fallback.js"></script>', `<script>${js}</script>`);
  }
  return html;
};

const resolveDistHtml = (): string => {
  if (!hasBundle) {
    return resolveFallbackHtml();
  }

  const jsContent = readFileSync(path.join(distDir, widgetArtifact.javascriptAsset ?? ''), 'utf-8');
  const cssContent = readFileSync(path.join(distDir, widgetArtifact.stylesheetAsset ?? ''), 'utf-8');

  return renderWidgetDocument({ css: cssContent, javascript: jsContent });
};

const widgetMode: Mode = resolveWidgetMode({
  artifact: widgetArtifact,
  fallbackRequested,
  nodeEnv: process.env.NODE_ENV,
});
const widgetHtml = widgetMode === 'fallback' ? resolveFallbackHtml() : resolveDistHtml();
const widgetResourceMeta = createWidgetResourceMeta(mcpConfig, widgetMode);

const createMcpServer = (networkIdentity: string): McpServer => {
  const server = new McpServer({ name: 'Kidbot-mcp', version: '0.1.0' });
  registerTools(server, { networkIdentity });

  registerAppResource(
    server,
    'kidbot_widget',
    widgetResourceUri,
    {
      title: 'Kidbot Widget',
      description: 'Kidbot interactive widget shell',
      _meta: widgetResourceMeta,
    },
    async () => ({
      contents: [
        {
          uri: widgetResourceUri,
          mimeType: RESOURCE_MIME_TYPE,
          text: widgetHtml,
          _meta: widgetResourceMeta,
        }
      ]
    })
  );

  return server;
};

const fixturesDir = path.resolve(__dirname, '../../../fixtures');
if (fallbackRequested && existsSync(fixturesDir)) {
  app.use('/fixtures', express.static(fixturesDir));
}

if (existsSync(distDir)) {
  app.use('/widget/kidbot-fallback.:extension', (_req, res, next) => {
    if (!fallbackRequested) {
      res.status(404).type('text').send('Offline demo is not enabled.');
      return;
    }
    next();
  });
  app.use('/widget', express.static(distDir));
}

const publicDir = path.resolve(__dirname, '../public');
if (existsSync(publicDir)) {
  app.use('/public', express.static(publicDir));
}

/**
 * Best-effort read of the agent-service provider mode so operators can see
 * from the public MCP health endpoint whether children are getting model
 * output or stub fixtures. Never affects `ok`, never blocks for long.
 */
const readAgentProviderMode = async (): Promise<{
  reachable: boolean;
  productionReady: boolean;
  provider?: string;
  legacyImageStorage?: 'retired';
  release?: { commit: string | null; environment: string | null };
}> => {
  if (mcpConfig.fallbackMode) {
    return { reachable: false, productionReady: false, provider: 'offline-fixture' };
  }
  try {
    const response = await fetch(`${mcpConfig.agentBaseUrl}/healthz`, {
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) {
      return { reachable: false, productionReady: false };
    }
    const body = (await response.json()) as {
      provider?: { mode?: unknown };
      imageStorage?: { mode?: unknown };
      ready?: unknown;
      release?: { commit?: unknown; environment?: unknown };
    };
    const mode = body.provider?.mode;
    // Republished so one public check can prove both services run the same
    // build, including when agent-service is only reachable privately.
    const commit = typeof body.release?.commit === 'string' ? body.release.commit : null;
    const environment = typeof body.release?.environment === 'string'
      ? body.release.environment
      : null;
    return {
      reachable: true,
      productionReady: isAgentProductionReady(body),
      ...(body.imageStorage?.mode === 'retired' ? {legacyImageStorage:'retired' as const} : {}),
      ...(typeof mode === 'string' ? { provider: mode } : {}),
      release: { commit, environment },
    };
  } catch {
    return { reachable: false, productionReady: false };
  }
};

app.get('/healthz', asyncRoute(async (_req, res) => {
  const [parentStore, requestControls, agentService] = await Promise.all([
    parentProfileStore.readiness(),
    requestControlStore.readiness(),
    readAgentProviderMode(),
  ]);
  const storesReady = parentStore.ready && requestControls.ready;
  const widgetProductionReady = widgetMode === 'dist' && widgetArtifact.distReady;
  const productionReady = storesReady
    && widgetProductionReady
    && agentService.productionReady
    && serviceLifecycle?.isDraining() !== true;
  const { ok, status } = resolveHealthStatus({
    nodeEnv: process.env.NODE_ENV,
    productionReady,
    storesReady,
  });
  res.status(status).json({
    ok,
    productionReady,
    mode: widgetMode,
    familyPlay: 'disabled',
    legacyWidget: legacyPrototypeEnabled() ? 'local-prototype' : 'retired',
    release: mcpRelease,
    originPolicy: mcpConfig.allowedOrigins ? 'allowlist' : 'unrestricted',
    agentService,
    widgetArtifact: {
      distReady: widgetArtifact.distReady,
      fallbackReady: widgetArtifact.fallbackReady,
      productionReady: widgetProductionReady,
      javascriptAsset: widgetArtifact.javascriptAsset,
      stylesheetAsset: widgetArtifact.stylesheetAsset,
    },
    parentProfileStore: parentStore,
    requestControlStore: requestControls,
    time: new Date().toISOString()
  });
}));

app.get('/livez', (_req, res) => {
  res.status(200).json({
    ok: true,
    draining: serviceLifecycle?.isDraining() === true,
    time: new Date().toISOString(),
  });
});

app.get('/privacy', (_req, res) => {
  res.type('html').send(privacyPolicyHtml);
});

app.get('/diag', (_req, res) => {
  const links: string[] = [];
  if (fallbackRequested && existsSync(fallbackHtmlPath)) {
    links.push('<li><a href="/widget/kidbot-fallback.html">Open fallback widget</a></li>');
  }
  if (existsSync(path.join(publicDir, 'diagnostic.html'))) {
    links.push('<li><a href="/public/diagnostic.html">Open diagnostic harness</a></li>');
  }
  links.push('<li><a href="/healthz">Health JSON</a></li>');
  links.push('<li><a href="/privacy">Privacy policy</a></li>');

  res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"/><title>Kidbot Diagnostics</title><style>body{font-family:system-ui;margin:32px;color:#111;} a{color:#0066cc;} .tag{display:inline-block;padding:4px 8px;border-radius:999px;background:#eef;border:1px solid #ccd;margin-left:8px;font-size:12px;text-transform:uppercase;letter-spacing:0.08em;}</style></head><body><h1>Kidbot Diagnostics <span class="tag">${widgetMode}</span></h1><p>Server port: ${mcpConfig.mcpPort}</p><ul>${links.join('')}</ul><p>Fixtures served from: ${fallbackRequested && existsSync(fixturesDir) ? '/fixtures' : 'not available'}</p></body></html>`);
});

app.post('/mcp', asyncRoute(async (req, res) => {
  const mcpServer = createMcpServer(req.ip ?? req.socket.remoteAddress ?? 'unknown');
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined
  });

  try {
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, req.body);

    res.on('close', () => {
      void transport.close();
      void mcpServer.close();
    });
  } catch (error) {
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: {
          code: -32603,
          message: 'Internal server error'
        },
        id: null
      });
    }
    void transport.close();
    void mcpServer.close();
  }
}));

const port = mcpConfig.mcpPort;
const httpServer = app.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`Kidbot MCP server listening on http://localhost:${port}`);
});

serviceLifecycle = createServiceLifecycle({
  server: httpServer,
  closeResources: async () => {
    await Promise.all([
      parentProfileStore.close?.(),
      requestControlStore.close?.(),
    ]);
  },
});

const shutdown = () => {
  void serviceLifecycle?.shutdown().then((result) => {
    if (result === 'forced') process.exitCode = 1;
  }).catch(() => {
    process.exitCode = 1;
    // eslint-disable-next-line no-console
    console.error('MCP shutdown failed while closing service resources.');
  });
};

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
