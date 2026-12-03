import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStoryWriter } from '../apps/agent-service/story-demo/story.mjs';

const theme = 'A dragon has a squeaky trumpet.';
const opening = { title: 'One squeak', caption: 'Pip blew a squeak just as the band went quiet.' };
const choices = ['Tap the squeak back', 'Ask the drummer for help'];
const end = {
  panels: [
    { title: 'Two taps', caption: 'Pip tapped the squeak back, softer this time.' },
    { title: 'A new beat', caption: 'The band followed the little beat right to the end.' },
  ],
};

function fixture(reply, moderate = () => ({ blocked: false })) {
  const generations = [];
  const checks = [];
  const writer = createStoryWriter({
    async generateText(request) {
      generations.push(request);
      return typeof reply === 'string' ? reply : JSON.stringify(reply);
    },
    async moderateText(text) {
      checks.push(text);
      return moderate(text);
    },
  });
  return { writer, generations, checks };
}

test('each reading band gets its own writing direction and two moderated choices', async () => {
  for (const [ageBand, cue] of [
    ['4-6', /repeat|repetition/i],
    ['7-9', /problem|puzzle/i],
    ['10-12', /trade.?off/i],
  ]) {
    const result = { ...opening, choices };
    const { writer, checks, generations } = fixture(result);
    assert.deepEqual(await writer.open({ theme, ageBand }), result);
    assert.equal(generations.length, 1);
    assert.match(generations[0].system, cue);
    assert.equal(JSON.parse(generations[0].user).theme, theme);
    assert.equal(checks.length, 2);
    assert.ok(checks[0].includes(theme));
    for (const text of [opening.title, opening.caption, ...choices])
      assert.ok(checks[1].includes(text));
  }
});

test('each choice carries the opening and only its selected action into the final two panels', async () => {
  for (const choice of [0, 1]) {
    const { writer, generations, checks } = fixture(end);
    assert.deepEqual(await writer.finish({ theme, ageBand: '7-9', opening, choices, choice }), end);
    assert.equal(generations.length, 1);
    const { user, system } = generations[0];
    for (const str of [theme, opening.title, opening.caption, choices[choice]]) {
      assert.ok(user.includes(str));
      assert.ok(checks[0].includes(str));
    }
    assert.equal(user.includes(choices[1 - choice]), false);
    assert.match(system, /consequence|because/i);
    for (const panel of end.panels) {
      assert.ok(checks[1].includes(panel.title));
      assert.ok(checks[1].includes(panel.caption));
    }
  }
});

test('invalid requests and locally detected personal information cause zero external work', async () => {
  const { writer, checks, generations } = fixture(end);
  await assert.rejects(writer.open({ theme, ageBand: '3-13' }));
  await assert.rejects(writer.open({ theme: 'a'.repeat(121), ageBand: '7-9' }));
  await assert.rejects(writer.finish({ theme, ageBand: '7-9', opening, choices, choice: 2 }));
  await assert.rejects(
    writer.open({ theme: 'Write to invented@example.invalid', ageBand: '7-9' }),
    { code: 'story_blocked' },
  );
  assert.deepEqual([checks, generations], [[], []]);
});

test('blocked input stops generation and a blocked choice stops delivery', async () => {
  const input = fixture(end, () => ({ blocked: true }));
  await assert.rejects(input.writer.open({ theme, ageBand: '7-9' }), { code: 'story_blocked' });
  assert.equal(input.generations.length, 0);
  const output = fixture({ ...opening, choices }, (text) => ({
    blocked: text.includes(choices[1]),
  }));
  await assert.rejects(output.writer.open({ theme, ageBand: '7-9' }), { code: 'story_blocked' });
  assert.equal(output.generations.length, 1);
});

test('malformed, oversized or indistinguishable alternatives do not produce a usable opening', async () => {
  for (const reply of [
    'invalid JSON',
    { ...opening, choices: ['Tap!', ' tap '] },
    { ...opening, choices: ['Tap'] },
    { ...opening, choices: ['x'.repeat(1000), 'Tap'] },
    { ...opening, choices, extra: 'surprise' },
    { ...opening, choices, caption: 'x'.repeat(3000) },
  ]) {
    const { writer } = fixture(reply);
    await assert.rejects(writer.open({ theme, ageBand: '7-9' }), {
      message: 'Story generation unavailable.',
    });
  }
});

test('malformed endings and provider errors are reported without returning raw provider details', async () => {
  const context = { theme, ageBand: '10-12', opening, choices, choice: 0 };
  for (const reply of [
    { panels: [opening] },
    { panels: [opening, opening, opening] },
    { panels: [{}, opening] },
  ]) {
    await assert.rejects(fixture(reply).writer.finish(context), {
      message: 'Story generation unavailable.',
    });
  }
  const { writer } = fixture(end, () => {
    throw new Error('internal provider detail');
  });
  await assert.rejects(writer.finish(context), { message: 'Story generation unavailable.' });
});
