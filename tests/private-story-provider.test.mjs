import assert from 'node:assert/strict';
import test from 'node:test';
import { createLiveWriter } from '../apps/agent-service/story-demo/live.mjs';
import { PROVIDER_CATEGORY_THRESHOLDS } from '../apps/agent-service/src/guardrails.ts';

const idea = { theme: 'A dragon plays the trumpet', ageBand: '7-9' };
const safeScores = Object.fromEntries(
  Object.keys(PROVIDER_CATEGORY_THRESHOLDS['7-9']).map((key) => [key, 0]),
);
const story = {
  title: 'The squeak',
  caption: 'The dragon squeaks a note.',
  choices: ['Tap the bell', 'Try a lower note'],
};

test('live adapter checks age-band scores before generation and before delivery', async (t) => {
  let scores = {},
    outputScores = safeScores;
  let generations = 0,
    mods = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(new URL(url).origin, 'https://api.openai.com');
    assert.equal(init.redirect, 'error');
    const body = JSON.parse(init.body);
    let response;
    if (new URL(url).pathname === '/v1/moderations') {
      mods++;
      response = {
        results: [{ flagged: false, category_scores: mods === 1 ? scores : outputScores }],
      };
    } else {
      generations++;
      assert.equal(new URL(url).pathname, '/v1/chat/completions');
      assert.equal(body.store, false);
      assert.equal(body.max_tokens, 500);
      response = { choices: [{ message: { content: JSON.stringify(story) } }] };
    }
    return Response.json(response);
  });
  const writer = createLiveWriter('synthetic-test-fixture');
  for (const invalid of [
    {},
    'unknown',
    { ...safeScores, violence: -1 },
    { ...safeScores, violence: '0' },
    { ...safeScores, violence: 1.1 },
  ]) {
    scores = invalid;
    mods = 0;
    await assert.rejects(writer.open(idea));
    assert.equal(generations, 0);
  }
  scores = safeScores;
  mods = 0;
  outputScores = {};
  await assert.rejects(writer.open(idea));
  assert.equal(generations, 1);
  mods = 0;
  outputScores = safeScores;
  assert.deepEqual(await writer.open(idea), story);
  assert.equal(generations, 2);
});
