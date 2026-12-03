import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { Pool } from 'pg';
import { randomUUID } from 'node:crypto';

export interface ControlHttpContext {
  readonly pool: Pool;
  readonly now: () => number;
  readonly parentOrigin: string;
  readonly playOrigin: string;
}

export class ControlError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

function publicError(code: string, status: number) {
  return { error: { code, retryable: status === 429 || status === 503, correlationId: randomUUID() } };
}

export function controlBoundary(origin: string, allowOidcCallback = false): RequestHandler {
  const host = new URL(origin).host;
  return (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' });
    const callback = allowOidcCallback && req.method === 'POST' &&
      req.originalUrl === '/api/v1/parent/callback';
    const mutation = !['GET', 'HEAD'].includes(req.method);
    const documentRequest = req.get('sec-fetch-mode') === 'navigate' ||
      ['document','iframe','frame','object','embed'].includes(req.get('sec-fetch-dest') ?? '') ||
      /\btext\/html\b/i.test(req.get('accept') ?? '');
    const crossSite = ['cross-site','same-site'].includes(req.get('sec-fetch-site') ?? '');
    if (!callback && (documentRequest || crossSite)) {
      res.status(403).json(publicError('principal_not_allowed',403));
      return;
    }
    if (req.headers.host !== host || (!callback && (
      (mutation || req.headers.origin !== undefined) && req.headers.origin !== origin
    ))) {
      res.status(403).json(publicError('principal_not_allowed', 403));
      return;
    }
    if (mutation && !req.is(callback ? 'application/x-www-form-urlencoded' : 'application/json')) {
      res.status(415).json(publicError('invalid_request', 415));
      return;
    }
    if (req.originalUrl.includes('?')) {
      res.status(400).json(publicError('invalid_request', 400));
      return;
    }
    next();
  };
}

export const controlErrorHandler: ErrorRequestHandler = (err: unknown, _req, res, next) => {
  if (res.headersSent) { next(err); return; }
  const typed = err instanceof ControlError && Number.isInteger(err.status) &&
    err.status >= 400 && err.status <= 599 && /^[a-z_]{1,48}$/.test(err.code);
  const bodyError = err && typeof err === 'object' && 'type' in err &&
    (err.type === 'entity.parse.failed' || err.type === 'entity.too.large');
  const status = typed ? err.status : bodyError ? 400 : 503;
  res.set('Cache-Control','no-store').status(status).json(publicError(
    typed ? err.code : bodyError ? 'invalid_request' : 'policy_unavailable', status));
};
