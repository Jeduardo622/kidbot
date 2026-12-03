import type { RequestHandler } from 'express';

const railwayHosted = () => Boolean(process.env.RAILWAY_ENVIRONMENT_ID || process.env.RAILWAY_SERVICE_ID);
export const legacyAgentEnabled = () =>
  !railwayHosted() &&
  (process.env.NODE_ENV === 'test' ||
    (process.env.NODE_ENV !== 'production' &&
      process.env.KIDBOT_LOCAL_DEV === '1' &&
      (process.env.FALLBACK_WIDGET === '1' || process.env.KIDBOT_STUB_PROVIDER === '1')));
export const legacyAgentGate: RequestHandler = (_req, res, next) => {
  if (legacyAgentEnabled()) {
    next();
    return;
  }
  res.status(403).json({ error: { code: 'first_party_activation_required' } });
};
