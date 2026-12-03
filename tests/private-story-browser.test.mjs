import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { startStoryDemo } from '../apps/agent-service/story-demo/server.mjs';

const requireBrowser = createRequire(new URL('../apps/mcp-server/package.json', import.meta.url));
const { chromium } = requireBrowser('playwright-core');

async function launchBrowser() {
  const installed =
    process.platform === 'win32'
      ? [
          'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
          'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
          'C:/Program Files/Google/Chrome/Application/chrome.exe',
          'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  const errors = [];
  for (const executablePath of [chromium.executablePath(), ...installed].filter(existsSync)) {
    try {
      return await chromium.launch({ executablePath, headless: true });
    } catch (error) {
      errors.push(error);
    }
  }
  throw new AggregateError(
    errors,
    'The private story browser test requires Chromium or Microsoft Edge.',
  );
}

const button = (page, name) => page.getByRole('button', { name, exact: true });
const heading = (page, name) => page.getByRole('heading', { name, exact: true });

test(
  'a presenter unlocks the studio and reads a three-panel story shaped by one choice',
  { timeout: 60_000 },
  async (t) => {
    const calls = [];
    const choices = ['Tap the squeak back', 'Ask the drummer for help'];
    const endings = [
      [
        { title: 'An echo', caption: 'Pip taps the tiny squeak again.' },
        { title: 'Squeak song', caption: 'The band plays along.' },
      ],
      [
        { title: 'Two friends', caption: 'Pip asks the drummer for a beat.' },
        { title: 'A duet', caption: 'The two friends make a tune.' },
      ],
    ];
    let releaseOpening;
    const firstOpening = new Promise((resolve) => {
      releaseOpening = resolve;
    });
    const writer = {
      async open({ theme, ageBand }) {
        calls.push(['open', theme, ageBand]);
        await firstOpening;
        return { title: 'A tiny squeak', caption: 'Pip lifts a trumpet. Squeak!', choices };
      },
      async finish({ ageBand, choice }) {
        calls.push(['finish', ageBand, choice]);
        return { panels: endings[choice] };
      },
    };
    const demo = await startStoryDemo({ writer });
    t.after(async () => {
      releaseOpening();
      await demo.close();
    });
    const browser = await launchBrowser();
    t.after(() => browser.close());
    const context = await browser.newContext({
      viewport: { width: 375, height: 812 },
      hasTouch: true,
      reducedMotion: 'reduce',
    });
    const offsite = [];
    await context.route('**/*', (route) => {
      if (new URL(route.request().url()).origin === demo.origin) return route.continue();
      offsite.push(route.request().resourceType());
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6_000);
    await page.goto(demo.origin);
    const code = page.getByLabel('Presenter code', { exact: true });
    await code.fill('incorrect');
    await button(page, 'Unlock studio').press('Enter');
    await page.getByRole('alert').filter({ hasText: /code/i }).waitFor();
    assert.deepEqual(calls, []);
    assert.equal(await button(page, 'Write opening').isVisible(), false);
    await code.fill(demo.code);
    await button(page, 'Unlock studio').press('Enter');

    const scenarios = [
      ['4–6', '4-6', 0],
      ['7–9', '7-9', 1],
      ['10–12', '10-12', 0],
    ];
    const theme = 'A dragon and a trumpet';
    for (const [label, band, choice] of scenarios) {
      await page.getByRole('textbox', { name: 'Story idea' }).fill(theme);
      const ageBands = page.getByRole('group', { name: 'Age band' });
      await ageBands.getByText(label, { exact: true }).tap();
      assert.ok(await ageBands.getByRole('radio', { name: label, exact: true }).isChecked());
      const start = button(page, 'Write opening');
      await start.press('Enter');
      if (band === '4-6') {
        await page
          .getByRole('status')
          .filter({ hasText: /writing the opening/i })
          .waitFor();
        assert.ok(await start.isDisabled());
        releaseOpening();
      }
      await heading(page, 'What happens next?').waitFor();
      await heading(page, 'A tiny squeak').waitFor();
      const firstChoice = button(page, choices[0]);
      const secondChoice = button(page, choices[1]);
      assert.ok(await firstChoice.isEnabled());
      assert.ok(await secondChoice.isEnabled());
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      );
      await button(page, choices[choice]).press('Enter');
      for (const panel of endings[choice]) {
        await heading(page, panel.title).waitFor();
        await page.getByText(panel.caption, { exact: true }).waitFor();
      }
      assert.equal(await heading(page, endings[1 - choice][1].title).count(), 0);
      const other = button(page, choices[1 - choice]);
      assert.ok((await other.count()) === 0 || (await other.isDisabled()));
      assert.deepEqual(calls.slice(-2), [
        ['open', theme, band],
        ['finish', band, choice],
      ]);
      if (band === '10-12') {
        await page.reload();
        await heading(page, endings[choice][1].title).waitFor();
        // A new tab shares the HttpOnly cookie but has no proof from the presenter's tab.
        const visitor = await context.newPage();
        try {
          await visitor.goto(demo.origin);
          await visitor.getByLabel('Presenter code', { exact: true }).waitFor();
          assert.equal(await heading(visitor, endings[choice][1].title).count(), 0);
        } finally {
          await visitor.close();
        }
      } else {
        await button(page, 'Start a new story').click();
      }
    }
    assert.equal(calls.length, 6);
    assert.deepEqual(offsite, []);
  },
);
