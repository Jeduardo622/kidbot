// Imported only by local synthetic tests. No real mail, real credentials, or external OIDC calls.
import express from 'express';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import * as oidc from 'openid-client';
import { ManagedParentOidc } from '../../src/auth/parentIdentityOidc.ts';

const secret = () => randomBytes(32).toString('base64url');
const html = (s) =>
  String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
const postForm = (action, fields, button) => `<form action="${html(action)}" method="post">
  ${Object.entries(fields)
    .map(([key, value]) => `<input type="hidden" name="${html(key)}" value="${html(value)}">`)
    .join('')}
  <button>${html(button)}</button></form>`;

export async function startSyntheticIdentity({ parentOrigin, now = Date.now }) {
  if (process.env.NODE_ENV === 'production')
    throw new Error('Synthetic identity is local test infrastructure');
  const host = new URL(parentOrigin).hostname;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host) && !host.endsWith('.localhost'))
    throw new Error('Local relying party required');
  const callback = new URL('/api/v1/parent/callback', parentOrigin).href;
  const clientId = 'kidbot-synthetic-relying-party',
    clientSecret = secret();
  const keys = await generateKeyPair('RS256', { extractable: true });
  const wrong = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'synthetic-signing', alg: 'RS256', use: 'sig' };
  const grants = new Map(),
    authRequests = new Map(),
    inbox = [],
    deliveries = new Set(),
    operations = new Map();
  const subjects = new Map(['A', 'B'].map((actor) => [actor, 'synthetic-parent-' + actor]));
  let nextClaims = {},
    badSignature = false,
    issuer;
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(express.urlencoded({ extended: false, limit: '12kb' }));
  app.get('/jwks', (_q, res) => res.json({ keys: [jwk] }));
  app.get('/authorize', (req, res) => {
    const a = req.query;
    if (
      a.client_id !== clientId ||
      a.redirect_uri !== callback ||
      a.response_type !== 'code' ||
      a.response_mode !== 'form_post' ||
      a.code_challenge_method !== 'S256' ||
      !a.nonce ||
      !a.state ||
      !a.code_challenge ||
      a.prompt !== 'login'
    )
      return res.sendStatus(400);
    const transaction = randomUUID();
    authRequests.set(transaction, {
      state: a.state,
      nonce: a.nonce,
      code_challenge: a.code_challenge,
      expires: now() + 300000,
    });
    res.type('html').send(`<!doctype html><html lang="en"><title>Synthetic parent verification</title>
      <main><h1>Verify a synthetic parent</h1>${[...subjects.keys()].map((actor) => postForm('/verify', { transaction, actor }, 'Verify parent ' + actor)).join('')}</main></html>`);
  });
  app.post('/verify', (req, res) => {
    const { transaction, actor } = req.body,
      a = authRequests.get(transaction);
    if (!['A', 'B'].includes(actor) || !a || a.expires <= now()) return res.sendStatus(400);
    if (!subjects.has(actor)) return res.sendStatus(403);
    authRequests.delete(transaction);
    const code = secret();
    grants.set(code, { ...a, actor });
    res.type('html').send(`<!doctype html><html lang="en"><title>Return to Kidbot</title>
      ${postForm(callback, { code, state: a.state, iss: issuer }, 'Return to Kidbot')}<script>document.forms[0].submit()</script></html>`);
  });
  app.post('/token', async (req, res) => {
    const a = grants.get(req.body.code);
    if (
      !a ||
      !subjects.has(a.actor) ||
      req.body.client_id !== clientId ||
      req.body.client_secret !== clientSecret ||
      req.body.grant_type !== 'authorization_code' ||
      req.body.redirect_uri !== callback ||
      typeof req.body.code_verifier !== 'string' ||
      createHash('sha256').update(req.body.code_verifier).digest('base64url') !== a.code_challenge ||
      a.expires <= now()
    )
      return res.status(400).json({ error: 'invalid_grant' });
    grants.delete(req.body.code);
    const seconds = Math.floor(now() / 1000);
    const claims = {
      sub: 'synthetic-parent-' + a.actor,
      email: 'synthetic-' + a.actor.toLowerCase() + '@example.invalid',
      email_verified: true,
      iss: issuer,
      aud: clientId,
      auth_time: seconds,
      iat: seconds,
      exp: seconds + 120,
      acr: 'synthetic-user-verification',
      amr: ['hwk', 'user'],
      nonce: a.nonce,
      ...nextClaims,
    };
    const key = badSignature ? wrong.privateKey : keys.privateKey;
    nextClaims = {};
    badSignature = false;
    const id_token = await new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).sign(key);
    if (!subjects.has(a.actor) || ![...subjects.values()].includes(claims.sub))
      return res.status(400).json({ error: 'invalid_grant' });
    res.json({ access_token: secret(), token_type: 'Bearer', expires_in: 120, id_token });
  });
  app.get('/factors', (_req, res) => {
    res.type('html').send(
      '<!doctype html><html lang="en"><title>Synthetic factors</title><h1>Verify the factor change</h1>' +
        [...operations.values()]
          .filter((op) => op.verifiedAtMs === null)
          .map((op) =>
            postForm('/factors', { id: op.transactionId }, 'Confirm ' + op.operation + ' for ' + op.subject),
          )
          .join('') +
        '</html>',
    );
  });
  app.post('/factors', (req, res) => {
    const op = operations.get(req.body.id);
    if (!op) return res.sendStatus(404);
    op.verifiedAtMs = now();
    res.redirect(303, new URL('/parent', parentOrigin).href);
  });
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    s.once('error', reject);
  });
  issuer = 'http://127.0.0.1:' + server.address().port;
  const config = new oidc.Configuration(
    {
      issuer,
      authorization_endpoint: issuer + '/authorize',
      token_endpoint: issuer + '/token',
      jwks_uri: issuer + '/jwks',
      response_modes_supported: ['form_post'],
      code_challenge_methods_supported: ['S256'],
    },
    clientId,
    clientSecret,
  );
  oidc.allowInsecureRequests(config); // Owned loopback test server only; absent from src.
  const managed = new ManagedParentOidc(config, 'synthetic-user-verification', ['hwk', 'user']);
  return {
    oidc: managed,
    inbox,
    issuer,
    eraseIdentity(mapping) {
      if (
        mapping.issuer !== issuer ||
        !['synthetic-parent-A', 'synthetic-parent-B'].includes(mapping.subject)
      )
        throw new Error('Identity outside the owned provider scope');
      const actor = mapping.subject.slice(-1);
      const existed = subjects.delete(actor);
      let codes = 0,
        factors = 0;
      for (const [code, grant] of grants)
        if (grant.actor === actor) {
          grants.delete(code);
          codes++;
        }
      for (const [key, op] of operations)
        if (op.issuer === issuer && op.subject === mapping.subject) {
          operations.delete(key);
          factors++;
        }
      if (
        subjects.has(actor) ||
        [...grants.values()].some((g) => g.actor === actor) ||
        [...operations.values()].some((op) => op.issuer === issuer && op.subject === mapping.subject)
      )
        throw new Error('Owned identity inventory remains');
      return { outcome: existed || codes || factors ? 'confirmed' : 'absent', codes, factors };
    },
    mail: {
      async deliver(id, message) {
        if (!deliveries.has(id)) {
          deliveries.add(id);
          inbox.push({ ...message });
        }
      },
    },
    factors: {
      managementUrl: issuer + '/factors',
      async begin(r) {
        if (r.issuer !== issuer || ![...subjects.values()].includes(r.subject))
          throw new Error('Unknown owned identity');
        operations.set(r.transactionId, { ...r, verifiedAtMs: null, remainingStrongFactors: 1 });
      },
      async confirmed(r) {
        const op = operations.get(r.transactionId);
        return op?.verifiedAtMs != null ? op : null;
      },
    },
    setNextClaims(claims, invalidSignature = false) {
      nextClaims = claims;
      badSignature = invalidSignature;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    },
  };
}
