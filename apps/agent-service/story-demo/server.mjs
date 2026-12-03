import { randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { z } from 'zod';

const twoHours = 2 * 60 * 60 * 1000;
const unlockWindow = 60_000;
const themeInput = z
  .object({
    theme: z.string().trim().min(3).max(120),
    ageBand: z.enum(['4-6', '7-9', '10-12']),
  })
  .strict();
const decisionInput = z
  .object({ id: z.string().min(1).max(64), choice: z.union([z.literal(0), z.literal(1)]) })
  .strict();

export function assertDevelopmentHost(env = process.env) {
  if (
    env.NODE_ENV === 'production' ||
    Object.keys(env).some((name) => name.startsWith('RAILWAY_'))
  ) {
    throw new Error('Run the private story demo on your local development machine.');
  }
}

function matches(candidate, expected) {
  if (typeof candidate !== 'string') return false;
  const bytes = Buffer.from(candidate);
  return bytes.length === expected.length && timingSafeEqual(bytes, expected);
}

async function listen(app, port) {
  for (let attempt = 0; attempt < 16; attempt++) {
    const server = app.listen(port || randomInt(49152, 65536), '127.0.0.1');
    try {
      await once(server, 'listening');
      return server;
    } catch (error) {
      if (port || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
    }
  }
  throw new Error('Could not bind a private port.');
}

export async function startStoryDemo({ writer, port = 0, maxCalls = 12, clock = Date.now }) {
  assertDevelopmentHost();
  const app = express();
  app.disable('x-powered-by');
  const code = randomBytes(6).toString('hex');
  const expectedCode = Buffer.from(code);
  const cookieName = 'kidbot_presenter_' + randomBytes(5).toString('hex');
  let origin;
  let session;
  let story = null;
  let busy = false;
  let remaining = maxCalls;
  let failedUnlocks = 0;
  let retryAt = 0;
  const fail = (res, status, error) => res.status(status).json({ error });

  function authorized(req) {
    if (!session || clock() >= session.expires) {
      session = undefined;
      story = null;
      return false;
    }
    const token = (req.headers.cookie || '')
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith(cookieName + '='))
      ?.slice(cookieName.length + 1);
    return matches(token, session.token) && matches(req.get('X-Story-Tab'), session.tab);
  }

  app.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    if ('http://' + req.headers.host !== origin || req.socket.remoteAddress !== '127.0.0.1') {
      return fail(res, 403, 'forbidden');
    }
    if (req.method === 'POST') {
      if (req.headers.origin !== origin) return fail(res, 403, 'forbidden');
      if (!req.is('application/json')) return fail(res, 415, 'invalid_input');
    }
    next();
  });
  // Only these three files are public. The service environment and source are outside this directory.
  for (const [route, name] of [
    ['/', 'index.html'],
    ['/app.js', 'app.js'],
    ['/style.css', 'style.css'],
  ]) {
    const asset = fileURLToPath(new URL('./public/' + name, import.meta.url));
    app.get(route, (_req, res) => res.sendFile(asset, { cacheControl: false }));
  }
  app.get('/api/session', (req, res) =>
    res.json(authorized(req) ? { unlocked: true, story } : { unlocked: false }),
  );
  app.use('/api', express.json({ limit: '2kb', inflate: false }));

  app.post('/api/unlock', (req, res) => {
    if (clock() >= retryAt) {
      failedUnlocks = 0;
      retryAt = clock() + unlockWindow;
    }
    if (failedUnlocks >= 8) return fail(res, 429, 'rate_limited');
    const tab = req.get('X-Story-Tab');
    if (!tab || !/^[0-9a-f]{32}$/.test(tab)) return fail(res, 400, 'invalid_input');
    if (!matches(req.body?.code, expectedCode)) {
      failedUnlocks++;
      return fail(res, 403, 'invalid_code');
    }
    const token = randomBytes(32).toString('hex');
    session = { token: Buffer.from(token), tab: Buffer.from(tab), expires: clock() + twoHours };
    story = null;
    failedUnlocks = 0;
    res.cookie(cookieName, token, {
      httpOnly: true,
      sameSite: 'strict',
      path: '/api',
      maxAge: twoHours,
    });
    res.json({ unlocked: true, story });
  });

  app.use('/api', (req, res, next) => (authorized(req) ? next() : fail(res, 401, 'expired')));

  async function writeTurn(req, res, action, data) {
    try {
      if (busy) return fail(res, 409, 'busy');
      if (remaining < (action === 'open' ? 2 : 1)) return fail(res, 429, 'budget_exhausted');
      busy = true;
      remaining--;
      try {
        const current = session;
        let next;
        if (action === 'open') {
          const { title, caption, choices } = await writer.open(data);
          next = {
            id: randomUUID(),
            ...data,
            opening: { title, caption },
            choices,
            choice: null,
            panels: [],
          };
        } else {
          const original = story;
          const { theme, ageBand, opening, choices } = original;
          const { panels } = await writer.finish({
            theme,
            ageBand,
            opening,
            choices,
            choice: data.choice,
          });
          next = { ...original, choice: data.choice, panels };
        }
        if (session !== current || !authorized(req)) return fail(res, 401, 'expired');
        story = next;
        res.json(story);
      } finally {
        busy = false;
      }
    } catch (error) {
      return error?.code === 'story_blocked'
        ? fail(res, 422, 'story_blocked')
        : fail(res, 503, 'unavailable');
    }
  }

  app.post('/api/story', (req, res) => {
    const input = themeInput.safeParse(req.body);
    if (!input.success) return fail(res, 400, 'invalid_input');
    return writeTurn(req, res, 'open', input.data);
  });
  app.post('/api/choice', (req, res) => {
    const input = decisionInput.safeParse(req.body);
    if (!input.success) return fail(res, 400, 'invalid_input');
    if (!story || story.id !== input.data.id) return fail(res, 409, 'choice_locked');
    if (story.choice !== null) {
      return story.choice === input.data.choice ? res.json(story) : fail(res, 409, 'choice_locked');
    }
    return writeTurn(req, res, 'finish', input.data);
  });
  app.use((_req, res) => fail(res, 404, 'missing'));
  app.use((error, _req, res, _next) =>
    fail(res, error.status === 413 ? 413 : 400, 'invalid_input'),
  );
  const server = await listen(app, port);
  origin = 'http://127.0.0.1:' + server.address().port;
  return {
    origin,
    code,
    close: async () => {
      session = undefined;
      story = null;
      const closed = new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      server.closeAllConnections();
      await closed;
    },
  };
}
