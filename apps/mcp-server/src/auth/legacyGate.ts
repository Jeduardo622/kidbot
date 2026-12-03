import type { RequestHandler } from 'express';

/** All hosted child play goes through the first-party API. Mounted before
 * JSON parsing and admission, including MCP requests without an Origin.
 */
export const legacyPrototypeEnabled = () =>
  !(process.env.RAILWAY_ENVIRONMENT_ID || process.env.RAILWAY_SERVICE_ID) &&
  (process.env.NODE_ENV === 'test' ||
    (process.env.NODE_ENV !== 'production' &&
      process.env.KIDBOT_LOCAL_DEV === '1' &&
      process.env.FALLBACK_WIDGET === '1'));

export const legacyMcpGate: RequestHandler = (_req, res, next) => {
  if (legacyPrototypeEnabled()) {
    next();
    return;
  }
  res.status(403).json({ error: { code: 'first_party_activation_required' } });
};

export const retiredWidget: RequestHandler = (req, res, next) => {
  if (legacyPrototypeEnabled()) {
    next();
    return;
  }
  res.set({
    'Cache-Control': 'no-store',
    'Permissions-Policy': 'microphone=(), camera=()',
    'Content-Security-Policy': "default-src 'none'; form-action 'none'; base-uri 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  if (req.method === 'GET' && ['/', '/index.html'].includes(req.path)) {
    res
      .type('html')
      .send(
        '<!doctype html><html lang="en"><title>Kidbot</title><main data-kidbot-mode="activation-required"><h1>Kidbot</h1><p>Family setup is required for play. Ask your grown-up to return when setup is available.</p></main></html>',
      );
    return;
  }
  res.status(410).end();
};
