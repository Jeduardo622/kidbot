import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startStoryDemo, assertDevelopmentHost } from '../apps/agent-service/story-demo/server.mjs';

const request = { theme: 'A dragon joins the band', ageBand: '7-9' };
const opening = {
  title: 'One squeak',
  caption: 'A squeak interrupts the band.',
  choices: ['Try a lower note', 'Ask the drummer'],
};
const ending = {
  panels: [
    { title: 'The beat', caption: 'The drummer taps back.' },
    { title: 'A duet', caption: 'They play together.' },
  ],
};

async function fixture(t, writer, options = {}) {
  const app = await startStoryDemo({ writer, ...options });
  t.after(app.close);
  let cookie;
  const post = (path, body, headers = {}) =>
    fetch(app.origin + path, {
      method: 'POST',
      headers: {
        Origin: app.origin,
        'X-Story-Tab': 'ab'.repeat(16),
        'Content-Type': 'application/json',
        ...(cookie && { Cookie: cookie }),
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const unlock = async () => {
    const r = await post('/api/unlock', { code: app.code });
    assert.equal(r.status, 200);
    const value = r.headers.get('set-cookie');
    assert.match(value, /HttpOnly/i);
    assert.match(value, /SameSite=Strict/i);
    cookie = value.split(';')[0];
  };
  return { ...app, post, unlock };
}

test('presenter controls, same-origin checks and invalid inputs precede paid work', async (t) => {
  let opens = 0;
  const app = await fixture(t, {
    open: async () => {
      opens++;
      return opening;
    },
  });
  assert.equal((await app.post('/api/story', request)).status, 401);
  assert.equal((await app.post('/api/unlock', { code: 'incorrect' })).status, 403);
  assert.equal(
    (await app.post('/api/unlock', { code: app.code }, { Origin: 'http://localhost:1' })).status,
    403,
  );
  await app.unlock();
  assert.equal((await app.post('/api/story', request, { 'X-Story-Tab': '' })).status, 401);
  assert.equal(
    (await app.post('/api/story', request, { 'X-Story-Tab': 'cd'.repeat(16) })).status,
    401,
  );
  assert.equal((await app.post('/api/story', request, { Origin: '' })).status, 403);
  assert.equal((await app.post('/api/story', { ...request, ageBand: '2-3' })).status, 400);
  assert.equal((await app.post('/api/story', { ...request, theme: 'x'.repeat(121) })).status, 400);
  assert.equal((await app.post('/api/story', { ...request, model: 'other' })).status, 400);
  assert.equal(opens, 0);
  assert.equal((await fetch(app.origin + '/.env')).status, 404);
  const shell = await fetch(app.origin);
  assert.match(shell.headers.get('cache-control'), /no-store/);
  assert.match(shell.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.doesNotMatch(await shell.text(), new RegExp(app.code));
});

test('one exclusive decision uses server-held context, is replayable and charges each turn once', async (t) => {
  let observed, release, entered;
  const wait = new Promise((resolve) => {
    release = resolve;
  });
  const writing = new Promise((resolve) => {
    entered = resolve;
  });
  let finishes = 0;
  const app = await fixture(
    t,
    {
      open: async () => opening,
      finish: async (data) => {
        observed = data;
        finishes++;
        entered();
        await wait;
        return ending;
      },
    },
    { maxCalls: 2 },
  );
  await app.unlock();
  const start = await app.post('/api/story', request);
  assert.equal(start.status, 200);
  const story = await start.json();
  assert.deepEqual(story.choices, opening.choices);
  assert.deepEqual(story.panels, []);
  assert.equal((await app.post('/api/choice', { id: 'missing', choice: 1 })).status, 409);
  const selected = app.post('/api/choice', { id: story.id, choice: 1 });
  await writing;
  try {
    assert.equal((await app.post('/api/choice', { id: story.id, choice: 0 })).status, 409);
  } finally {
    release();
  }
  const done = await selected;
  assert.equal(done.status, 200);
  const result = await done.json();
  assert.deepEqual(result.panels, ending.panels);
  assert.equal(result.choice, 1);
  assert.equal(observed.theme, request.theme);
  assert.deepEqual(observed.opening, story.opening);
  assert.equal(observed.choice, 1);
  assert.deepEqual(
    await (await app.post('/api/choice', { id: story.id, choice: 1 })).json(),
    result,
  );
  assert.equal((await app.post('/api/choice', { id: story.id, choice: 0 })).status, 409);
  assert.equal((await app.post('/api/story', request)).status, 429);
  assert.equal(finishes, 1);
});

test('paid work failures stay private and restricted hosts refuse the launcher', async (t) => {
  let now = 0;
  const app = await fixture(
    t,
    {
      open: async () => {
        throw new Error('private upstream detail');
      },
    },
    { clock: () => now },
  );
  await app.unlock();
  const fail = await app.post('/api/story', request);
  assert.equal(fail.status, 503);
  assert.deepEqual(await fail.json(), { error: 'unavailable' });
  now += 3 * 60 * 60 * 1000;
  assert.equal((await app.post('/api/story', request)).status, 401);
  for (const env of [
    { NODE_ENV: 'production' },
    { RAILWAY_ENVIRONMENT_ID: 'staging' },
    { RAILWAY_SERVICE_ID: 'demo' },
  ]) {
    assert.throws(() => assertDevelopmentHost(env));
  }
});
