import express from 'express';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { controlBoundary, controlErrorHandler } from './controlHttp.js';
import {
  createParentConsentRouter,
  createParentProfileIntake,
  createProfileIntentGuard,
  createConsentCallback,
  type ConsentDependencies,
} from './consentRoutes.js';
import { createParentIdentityRouter } from './parentIdentityRoutes.js';
import { createDeviceRouter, createParentDeviceRouter } from './deviceRoutes.js';
import type { PairingOptions } from './deviceRoutesSecurity.js';
import { createPlayRuntime, type PlayRuntimeOptions } from './activatedPlay.js';
import { createPrivacyRouter } from './privacyRoutes.js';
import { consumeParentEntry, entryCookie } from './parentEntry.js';
import { asyncRoute } from '../async-route.js';
import { withControlTransaction } from './controlStore.js';
import { requireServingPermission } from './restoreGate.js';

export interface FirstPartyInstallation {
  consent: ConsentDependencies;
  pairing: PairingOptions;
  work: PlayRuntimeOptions;
}

const defaultStaticRoot = fileURLToPath(
  new URL('../../../web-widget/dist-standalone/', import.meta.url),
);

/** Each app owns one host. Internal handlers are mounted on a private service listener. */
export function createFirstPartyApps(
  installation: FirstPartyInstallation,
  staticRoot = defaultStaticRoot,
) {
  const { consent: d, pairing, work } = installation;
  const urls = [d.parentOrigin, d.playOrigin].map((o) => new URL(o));
  const synthetic = work.mode === 'synthetic';
  if (
    urls[0]!.hostname === urls[1]!.hostname ||
    urls.some((u) => u.origin !== u.href.slice(0, -1) || u.username || u.password) ||
    (synthetic
      ? process.env.NODE_ENV !== 'test' ||
        process.env.RAILWAY_SERVICE_ID ||
        process.env.RAILWAY_ENVIRONMENT_ID ||
        urls.some(
          (u) =>
            !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) &&
            !u.hostname.endsWith('.localhost'),
        )
      : urls.some((u) => u.protocol !== 'https:'))
  ) {
    throw new Error('Invalid first-party deployment origins');
  }
  // Real child processing requires a reviewed vendor-specific installation.
  // The repository currently has only a local end-to-end installation.
  if (!synthetic)
    throw new Error(
      'Production first-party release is awaiting approved processor and verifier installation',
    );
  const runtime = createPlayRuntime(work);
  const checkRestore: express.RequestHandler = (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    void requireServingPermission(work.attestStoreReady).then(() => next(), next);
  };
  const make = (origin: string, role: 'parent' | 'play') => {
    const app = express();
    app.disable('x-powered-by');
    app.use((req, res, next) => {
      res.set({
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Permissions-Policy': 'microphone=(), camera=(), geolocation=()',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
      });
      if (req.headers.host !== new URL(origin).host) {
        res.sendStatus(404);
        return;
      }
      next();
    });
    app.use(checkRestore);
    app.use('/api/v1', controlBoundary(origin, role === 'parent'));
    app.get('/api/v1/site', (_req, res) =>
      res.json({ role, parentOrigin: d.parentOrigin, playOrigin: d.playOrigin }),
    );
    if (role === 'play') app.use('/api/v1/play', runtime.playRouter);
    if (role === 'parent') app.use('/api/v1', createParentProfileIntake(d));
    app.use('/api/v1', express.json({ limit: '12kb' }));
    if (role === 'parent') {
      app.post(
        '/api/v1/parent/enter',
        asyncRoute(async (req, res) => {
          const allowed = await withControlTransaction(d.pool, (c) =>
            consumeParentEntry(c, req, d.now),
          );
          res.clearCookie(entryCookie, {
            httpOnly: true,
            secure: true,
            sameSite: 'strict',
            path: '/',
          });
          if (allowed) res.status(204).end();
          else res.status(401).json({ error: { code: 'authentication_required' } });
        }),
      );
      app.use(
        '/api/v1/parent',
        createPrivacyRouter({ ...d, attestStoreReady: work.attestStoreReady }),
      );
      app.use(
        '/api/v1',
        createParentIdentityRouter(d, createProfileIntentGuard(d)),
        createParentConsentRouter(d),
        createParentDeviceRouter(pairing),
      );
    } else app.use('/api/v1', createDeviceRouter(pairing));
    app.use('/api', (_req, res) =>
      res.status(404).json({ error: { code: 'resource_unavailable' } }),
    );
    app.use(
      '/assets',
      express.static(resolve(staticRoot, 'assets'), {
        index: false,
        cacheControl: false,
        redirect: false,
      }),
    );
    app.get(role === 'parent' ? ['/', '/parent', '/activate'] : ['/', '/play'], (_req, res) =>
      res.sendFile(resolve(staticRoot, 'standalone.html')),
    );
    app.use(controlErrorHandler);
    return app;
  };
  const internal = express();
  internal.disable('x-powered-by');
  internal.use(checkRestore);
  internal.use('/internal/control-jobs', runtime.internalRouter);
  internal.use('/internal/consent-receipts', createConsentCallback(d));
  internal.use(controlErrorHandler);
  return {
    parent: make(d.parentOrigin, 'parent'),
    play: make(d.playOrigin, 'play'),
    internal,
    runtime,
  };
}
