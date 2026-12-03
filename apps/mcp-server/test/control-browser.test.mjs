import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { withControlStack } from './support/control-stack.mjs';
import { createControlFamily } from './support/control-account-fixture.mjs';
import { withControlTransaction } from '../src/auth/controlStore.ts';
import { recordDeletion } from '../src/auth/controlWork.ts';

async function openBrowser() {
  const installed =
    process.platform === 'win32'
      ? [
          'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
          'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
          'C:/Program Files/Google/Chrome/Application/chrome.exe',
          'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  const errors=[];
  for (const executablePath of [chromium.executablePath(),...installed]) {
    if (
      !(await access(executablePath).then(
        () => true,
        () => false,
      ))
    )
      continue;
    try {
      const browser=await chromium.launch({
        executablePath,
        headless: true,
        ignoreDefaultArgs: ['--disable-back-forward-cache'],
        args: ['--host-resolver-rules=MAP parent.localhost 127.0.0.1, MAP play.localhost 127.0.0.1'],
      });
      console.info('Family browser gate:', executablePath.split(/[\\/]/).at(-1), browser.version());
      return browser;
    } catch (error) { errors.push(error); }
  }
  throw new AggregateError(errors,'The browser gate requires a working Microsoft Edge or Chromium installation.');
}
const button = (page, name) => page.getByRole('button', { name, exact: true });
async function verifyParent(page, actor = 'A') {
  await button(page, 'Verify parent ' + actor).click();
  await page.waitForURL((url) => url.hostname === 'parent.localhost');
}
async function signIn(page, parentOrigin, actor = 'A') {
  await page.goto(parentOrigin + '/parent');
  await button(page, 'Create an account or sign in').click();
  await verifyParent(page, actor);
  await page.getByRole('navigation', { name: 'Family settings', exact: true }).waitFor();
}
async function chooseSection(page, name) {
  await page
    .getByRole('navigation', { name: 'Family settings' })
    .getByRole('button', { name, exact: true })
    .click();
}

test(
  'an unattended visible shared parent tab locks at its deadline without a background session refresh',
  { timeout: 90000 },
  async () => {
    await withControlStack(async ({ parentOrigin, advance }) => {
      const browser = await openBrowser();
      try {
        const page = await browser.newPage();
        await page.clock.install();
        await signIn(page, parentOrigin);
        const reads = [];
        page.on('request', (r) => {
          if (r.url().includes('/api/v1/parent/')) reads.push(r.method());
        });
        advance(5 * 60000 + 1);
        await page.clock.fastForward(5 * 60000 + 1);
        await page.getByRole('heading', { name: 'Parent sign in' }).waitFor();
        assert.equal(await page.getByRole('navigation', { name: 'Family settings' }).count(), 0);
        assert.deepEqual(reads, []);
        assert.equal(
          await page.evaluate(async () => (await fetch('/api/v1/parent/me')).status),
          401,
        );
      } finally {
        await browser.close();
      }
    });
  },
);
async function createPlayer(page, age, preset) {
  await chooseSection(page, 'Players');
  await page.getByRole('combobox', { name: /^Age band/ }).selectOption(age);
  await page.getByRole('combobox', { name: /^Player preset/ }).selectOption(preset);
  await page.getByLabel('This consent covers this player').check();
  const history = page.getByRole('checkbox', { name: 'Activity history', exact: true });
  if (await history.count()) await history.check();
  await button(page, 'Create player').click();
  await verifyParent(page);
  await Promise.all([
    page.waitForResponse(
      (r) => r.url().endsWith('/api/v1/parent/children') && r.request().method() === 'POST',
    ),
    button(page, 'Confirm player').click(),
  ]);
  await button(page, 'Confirm player').waitFor({ state: 'hidden' });
}
async function verifyConsent(page, verifyPending, beforeVerification) {
  await chooseSection(page, 'Consent');
  await page.getByLabel('I am the parent or legal guardian').check();
  await page.getByLabel('Activity history', { exact: true }).check();
  await button(page, 'Verify parental consent').click();
  await verifyParent(page);
  await button(page, 'Confirm consent request').click();
  await page.getByText('Verification pending', { exact: true }).waitFor();
  if (beforeVerification) await beforeVerification();
  await verifyPending();
  await button(page, 'Refresh status').click();
  await page.getByText('Verification verified', { exact: true }).waitFor();
}
async function createPairing(page, playOrigin) {
  await page.goto(playOrigin + '/play');
  await button(page, 'Get a setup code').click();
  const code = await page.locator('.setup-code strong').textContent();
  assert.ok(
    /^[BCDFGHJKLMNPQRSTVWXZ]{5}-[BCDFGHJKLMNPQRSTVWXZ]{5}$/.test(code ?? ''),
    'displayed grouped code',
  );
  const link = page.getByRole('link', { name: /^http/ });
  assert.equal(new URL(await link.getAttribute('href')).search, '');
  return code;
}
async function approve(page, code, childId) {
  await chooseSection(page, 'Devices');
  await page
    .getByLabel('Device code', { exact: true })
    .fill(code)
    .catch(() => {
      throw new Error('Device code control unavailable');
    });
  await button(page, 'Review device').click();
  const group = page.getByRole('group', { name: 'Match this device' });
  const phrase = await group.locator('strong').innerText();
  await page.getByLabel('Player for this device').selectOption(childId);
  await button(page, 'Approve device').click();
  await verifyParent(page);
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/approve') && r.request().method() === 'POST'),
    button(page, 'Confirm activation').click(),
  ]);
  await page.getByRole('heading', { name: 'Confirm on the play device' }).waitFor();
  assert.ok(
    (await page.locator('section strong').allTextContents()).includes(phrase),
    'phrase survives only through the handoff',
  );
  return phrase;
}

async function confirmPairing(play, phrase, preset) {
  await play.bringToFront();
  await button(play, 'Confirm on this device').waitFor();
  assert.equal(await play.locator('main strong').first().innerText(), phrase);
  await play.getByText(preset, { exact: true }).waitFor();
  await button(play, 'Confirm on this device').click();
  await play.getByRole('heading', { name: 'Play with Kidbot', exact: true }).waitFor();
}

test(
  'real browser completes signup, verified synthetic consent, sibling setup, shared handoff, one-device revocation and independent renewal',
  { timeout: 240000 },
  async (t) => {
    await withControlStack(
      async ({
        parentOrigin,
        playOrigin,
        verifyPending,
        first,
        advance,
        now,
        workers,
        workerSinks,
        setRestoreHold,
      }) => {
        const browser = await openBrowser();
        const context = await browser.newContext();
        const other = await browser.newContext();
        context.setDefaultTimeout(14000);
        other.setDefaultTimeout(14000);
        await context.addInitScript(() => {
          // Pages restored from a browser history snapshot must already have
          // dropped private DOM before application revalidation starts.
          window.addEventListener('pageshow', (event) => {
            if (event.persisted)
              window.__familyHistorySnapshot = {
                privateParent: !!document.querySelector('nav[aria-label="Family settings"]'),
                conversation: !!document.querySelector('ol[aria-label="Conversation"]'),
              };
          });
        });
        const direct = await context.newPage();
        const page = await context.newPage();
        const remoteRequests = new Set();
        const responses = [];
        context.on('response', (r) => {
          const path = new URL(r.url()).pathname;
          if (path.startsWith('/api/v1/') && r.status() >= 400)
            responses.push(path.replace(/[a-f0-9-]{36}/g, '[id]') + ' ' + r.status());
        });
        context.on('request', (request) => {
          const url = new URL(request.url());
          if (
            ['http:', 'https:'].includes(url.protocol) &&
            !['127.0.0.1', 'parent.localhost', 'play.localhost'].includes(url.hostname)
          ) {
            remoteRequests.add(url.hostname);
          }
        });
        try {
          assert.equal(
            (await page.goto(parentOrigin + '/parent')).status(),
            200,
            'first-party parent bundle must be built',
          );
          await page.getByRole('heading', { name: 'Parent sign in' }).waitFor();
          assert.equal(await page.getByRole('navigation', { name: 'Family settings' }).count(), 0);
          await signIn(page, parentOrigin);
          await verifyConsent(page, verifyPending, async () => {
            assert.equal(
              (await first.query('SELECT count(*)::int AS n FROM kidbot.child_profile')).rows[0].n,
              0,
            );
            const disposable = await createControlFamily(first, { nowMs: now() });
            const child = await first.query(
              'SELECT version FROM kidbot.child_profile WHERE id=$1',
              [disposable.childId],
            );
            await withControlTransaction(first, (c) =>
              recordDeletion(
                c,
                { ...disposable, expectedVersion: Number(child.rows[0].version) },
                now(),
              ),
            );
            assert.ok((await first.query('SELECT id FROM kidbot.parent_mail')).rowCount);
            assert.ok(
              (await first.query('SELECT attempt_id FROM kidbot.verification_dispatch')).rowCount,
            );
            const before = workerSinks();
            setRestoreHold(true);
            for (const worker of workers) await assert.rejects(worker, (err) => err.status === 503);
            assert.deepEqual(workerSinks(), before);
            assert.equal(
              (await first.query('SELECT id FROM kidbot.deletion_step WHERE attempts>0')).rowCount,
              0,
            );
            setRestoreHold(false);
          });
          for (const [age, preset] of [
            ['4-6', 'blue_fox'],
            ['7-9', 'green_turtle'],
            ['10-12', 'gold_owl'],
          ]) {
            await createPlayer(page, age, preset);
          }
          const profiles = await first.query(
            'SELECT id,age_band,preset FROM kidbot.child_profile ORDER BY preset',
          );
          assert.equal(profiles.rowCount, 3);
          const child = profiles.rows.find((row) => row.preset === 'blue_fox');
          // Use a second existing tab to navigate directly while an authenticated
          // parent tab can still read the same JSON endpoint as a same-origin fetch.
          assert.equal(
            await page.evaluate(async () => (await fetch('/api/v1/parent/devices')).status),
            200,
          );
          const navigation = await direct.goto(parentOrigin + '/api/v1/parent/devices');
          assert.equal(navigation.status(), 403);
          assert.deepEqual(Object.keys(await navigation.json()), ['error']);
          await page.goto(playOrigin + '/play');
          await button(page, 'Get a setup code').waitFor();
          await page.goBack();
          await page.getByRole('heading', { name: 'Parent sign in' }).waitFor();
          assert.equal(await page.getByRole('navigation', { name: 'Family settings' }).count(), 0);
          const restoredParent = await page.evaluate(() => window.__familyHistorySnapshot);
          if (restoredParent)
            assert.deepEqual(restoredParent, { privateParent: false, conversation: false });
          t.diagnostic(
            restoredParent
              ? 'Edge/Chromium restored a cleared parent history snapshot.'
              : 'Edge/Chromium reloaded the protected parent history entry.',
          );
          await signIn(page, parentOrigin);

          // One physical browser profile, two true hostnames. The setup code is
          // entered on the parent page and the challenge stays on the play host.
          const play = await context.newPage();
          const code = await createPairing(play, playOrigin);
          await page.bringToFront();
          if (await button(page, 'Create an account or sign in').isVisible())
            await signIn(page, parentOrigin);
          const phrase = await approve(page, code, child.id);
          const admin = await page.evaluate(async () => (await fetch('/api/v1/parent/me')).status);
          assert.equal(admin, 401, 'the approving parent has logged out before child issuance');
          await confirmPairing(play, phrase, 'Blue Fox');
          assert.ok((await play.getByText('Blue Fox', { exact: true }).count()) > 0);
          for (const label of ['Green Turtle', 'Gold Owl', 'Family settings'])
            assert.equal(await play.getByText(label, { exact: true }).count(), 0);
          const cookieFlags = (await context.cookies(playOrigin)).filter((c) =>
            ['__Host-kb-play', '__Host-kb-device'].includes(c.name),
          );
          assert.equal(cookieFlags.length, 2);
          assert.ok(
            cookieFlags.every(
              (c) =>
                c.httpOnly &&
                c.secure &&
                c.sameSite === 'Strict' &&
                c.domain === 'play.localhost' &&
                c.path === '/',
            ),
          );
          assert.equal(await play.evaluate(() => document.cookie.includes('__Host-kb-')), false);
          assert.equal(await button(play, 'Start Voice Input').count(), 0);
          await play
            .getByLabel('Your question or story idea')
            .fill('Where does a synthetic paper fox play?');
          await button(play, 'Ask').click();
          await play.getByRole('list', { name: 'Conversation' }).waitFor();
          await context.setOffline(true);
          await play.getByRole('heading', { name: 'Offline coloring' }).waitFor();
          assert.equal(await play.getByRole('list', { name: 'Conversation' }).count(), 0);
          assert.equal(await play.getByLabel('Your question or story idea').count(), 0);
          await context.setOffline(false);
          await play.getByRole('heading', { name: 'Play with Kidbot' }).waitFor();

          const sibling = profiles.rows.find((row) => row.preset === 'green_turtle');
          const siblingPlay = await other.newPage();
          const siblingCode = await createPairing(siblingPlay, playOrigin);
          await page.bringToFront();
          await signIn(page, parentOrigin);
          const siblingPhrase = await approve(page, siblingCode, sibling.id);
          await confirmPairing(siblingPlay, siblingPhrase, 'Green Turtle');
          assert.equal(await siblingPlay.getByText('Blue Fox', { exact: true }).count(), 0);
          await siblingPlay
            .getByLabel('Your question or story idea')
            .fill('A synthetic turtle drew a leaf.');
          await button(siblingPlay, 'Ask').click();
          await siblingPlay.getByRole('list', { name: 'Conversation' }).waitFor();
          const {
            rows: [oldJob],
          } = await first.query('SELECT id FROM kidbot.generation_job WHERE child_id=$1', [
            sibling.id,
          ]);
          await signIn(page, parentOrigin);
          await chooseSection(page, 'Devices');
          const siblingDevice = page
            .getByRole('listitem')
            .filter({ hasText: 'Green Turtle' })
            .getByRole('button', { name: 'Revoke device' });
          await Promise.all([
            page.waitForResponse(
              (r) => r.url().endsWith('/revoke') && r.request().method() === 'POST',
            ),
            siblingDevice.click(),
          ]);
          await siblingPlay.reload();
          await button(siblingPlay, 'Get a setup code').waitFor();
          assert.equal(await siblingPlay.getByRole('tablist', { name: 'Activities' }).count(), 0);
          // The very same storage context now pairs to a different sibling.
          const owl = profiles.rows.find((row) => row.preset === 'gold_owl');
          const owlCode = await createPairing(siblingPlay, playOrigin);
          await confirmPairing(siblingPlay, await approve(page, owlCode, owl.id), 'Gold Owl');
          assert.equal(await siblingPlay.getByText('Green Turtle', { exact: true }).count(), 0);
          assert.equal(await siblingPlay.getByRole('list', { name: 'Conversation' }).count(), 0);
          assert.equal(
            await siblingPlay.evaluate(
              async (id) => (await fetch('/api/v1/play/jobs/' + id)).status,
              oldJob.id,
            ),
            404,
          );
          await button(siblingPlay, 'Sign out').click();
          await button(siblingPlay, 'Sign out this device').click();
          await button(siblingPlay, 'Get a setup code').waitFor();
          await play.bringToFront();
          const original = await first.query(
            'SELECT id,credential_revision FROM kidbot.device_grant WHERE child_id=$1',
            [child.id],
          );
          advance(11 * 60000);
          await play.reload();
          await play.getByRole('heading', { name: 'Play with Kidbot', exact: true }).waitFor();
          const renewed = await first.query(
            'SELECT id,credential_revision FROM kidbot.device_grant WHERE child_id=$1',
            [child.id],
          );
          assert.equal(renewed.rowCount, 1);
          assert.equal(renewed.rows[0].id, original.rows[0].id);
          assert.ok(
            Number(renewed.rows[0].credential_revision) >
              Number(original.rows[0].credential_revision),
          );
          assert.equal(await play.getByRole('list', { name: 'Conversation' }).count(), 0);
          await play.getByRole('link', { name: 'Grown-up settings', exact: true }).click();
          await play.getByRole('heading', { name: 'Parent sign in', exact: true }).waitFor();
          assert.equal(await play.getByText('Blue Fox', { exact: true }).count(), 0);
          await play.goBack();
          await play.getByRole('heading', { name: 'Play with Kidbot', exact: true }).waitFor();
          const snapshot = await play.evaluate(() => window.__familyHistorySnapshot);
          if (snapshot) assert.deepEqual(snapshot, { privateParent: false, conversation: false });
          await button(play, 'Sign out').click();
          await button(play, 'Sign out this device').click();
          await button(play, 'Get a setup code').waitFor();
          assert.equal(
            (
              await first.query(
                "SELECT count(*)::int AS n FROM kidbot.device_grant WHERE state='active'",
              )
            ).rows[0].n,
            0,
          );
          assert.deepEqual([...remoteRequests], []);
        } catch (error) {
          throw new Error(
            `Browser checkpoint failed. API denials: ${responses.slice(-12).join(', ')}`,
            {
              cause: error,
            },
          );
        } finally {
          await other.close();
          await context.close();
          await browser.close();
        }
      },
    );
  },
);

test(
  'core withdrawal fences play through re-consent, fresh activation, scoped export and deletion',
  { timeout: 240000 },
  async () => {
    await withControlStack(
      async ({ parentOrigin, playOrigin, verifyPending, first, pump, dispatchCount }) => {
        const browser = await openBrowser();
        const parent = await browser.newContext();
        const device = await browser.newContext();
        parent.setDefaultTimeout(16000);
        device.setDefaultTimeout(16000);
        const page = await parent.newPage();
        const play = await device.newPage();
        const readSession = () =>
          play.evaluate(async () => (await fetch('/api/v1/play/session')).status);
        const selectPlayer = async (id) => {
          await chooseSection(page, 'Players');
          await page.getByRole('combobox', { name: /^Manage player/ }).selectOption(id);
        };
        // Send only the same synthetic activity body and view identifier a stale
        // tab already had. Authentication remains entirely in real browser cookies.
        const submitFromStaleView = (viewId) =>
          play.evaluate(async (view) => {
            return (
              await fetch('/api/v1/play/jobs', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'Idempotency-Key': crypto.randomUUID(),
                  'X-Kidbot-View': view,
                },
                body: JSON.stringify({
                  activity: 'voice',
                  input: { text: 'Synthetic paper fox', persona: 'robot' },
                }),
              })
            ).status;
          }, viewId);
        try {
          await signIn(page, parentOrigin);
          await verifyConsent(page, verifyPending);
          await createPlayer(page, '7-9', 'green_turtle');
          const child = (await first.query('SELECT id FROM kidbot.child_profile')).rows[0];
          const firstCode = await createPairing(play, playOrigin);
          await confirmPairing(play, await approve(page, firstCode, child.id), 'Green Turtle');
          await play.getByLabel('Your question or story idea').fill('A test turtle has a story.');
          await button(play, 'Ask').click();
          await play.getByRole('list', { name: 'Conversation' }).waitFor();
          const previousView = await play.evaluate(
            async () => (await (await fetch('/api/v1/play/session')).json()).viewId,
          );
          await signIn(page, parentOrigin);
          await selectPlayer(child.id);
          await button(page, 'Withdraw Core play').click();
          await page.getByText('Core play · revoked', { exact: true }).waitFor();
          const countBefore = dispatchCount();
          assert.equal(await submitFromStaleView(previousView), 403);
          assert.equal(dispatchCount(), countBefore);
          assert.equal(await readSession(), 403);
          await play.reload();
          await button(play, 'Get a setup code').waitFor();
          assert.equal(await play.getByRole('list', { name: 'Conversation' }).count(), 0);

          // A fresh authenticated notice, evidence and binding precede a second
          // parent-approved pairing; the old device remains unusable throughout.
          await verifyConsent(page, verifyPending);
          await selectPlayer(child.id);
          await button(page, 'Enable Core play').click();
          await verifyParent(page);
          await button(page, 'Confirm permission').click();
          await button(page, 'Confirm permission').waitFor({ state: 'hidden' });
          assert.equal(await submitFromStaleView(previousView), 403);
          assert.equal(dispatchCount(), countBefore);
          const secondCode = await createPairing(play, playOrigin);
          await confirmPairing(play, await approve(page, secondCode, child.id), 'Green Turtle');
          assert.equal(await submitFromStaleView(previousView), 403);
          assert.equal(dispatchCount(), countBefore);
          assert.equal(await play.getByRole('list', { name: 'Conversation' }).count(), 0);
          const freshView = await play.evaluate(
            async () => (await (await fetch('/api/v1/play/session')).json()).viewId,
          );
          assert.notEqual(freshView, previousView);
          await play
            .getByLabel('Your question or story idea')
            .fill('Another synthetic turtle story.');
          await button(play, 'Ask').click();
          await play.getByRole('list', { name: 'Conversation' }).waitFor();

          await signIn(page, parentOrigin);
          await chooseSection(page, 'Privacy');
          await page.getByLabel('Choose what to manage').selectOption(child.id);
          await button(page, 'Request private export').click();
          await verifyParent(page);
          await button(page, 'Request private export').click();
          const exportButton = button(page, 'Download private export');
          await exportButton.waitFor();
          const {
            rows: [exportRecord],
          } = await first.query('SELECT id FROM kidbot.private_export WHERE child_id=$1', [
            child.id,
          ]);
          const exportPath = '/api/v1/parent/exports/' + exportRecord.id;
          const [download] = await Promise.all([
            page.waitForEvent('download'),
            exportButton.click(),
          ]);
          assert.equal(await download.failure(), null);
          const stream = await download.createReadStream();
          const chunks = [];
          for await (const chunk of stream) chunks.push(chunk);
          const exported = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          assert.equal(exported.format, 'kidbot-retained-v1');
          assert.deepEqual(
            exported.profiles.map((profile) => profile.id),
            [child.id],
          );
          assert.ok(exported.creations.length >= 1);
          await page.getByRole('checkbox', { name: /I want to delete/ }).check();
          await button(page, 'Confirm deletion').click();
          await verifyParent(page);
          await page.getByRole('checkbox', { name: /I want to delete/ }).check();
          await Promise.all([
            page.waitForResponse(
              (r) => r.url().endsWith('/parent/deletions') && r.status() === 202,
            ),
            button(page, 'Confirm deletion').click(),
          ]);
          const afterDelete = dispatchCount();
          assert.equal(await submitFromStaleView(freshView), 403);
          assert.equal(dispatchCount(), afterDelete);
          await pump();
          await button(page, 'Check deletion progress').click();
          await page.getByText('Confirmed cleanup complete', { exact: true }).first().waitFor();
          const oldExport = await page.evaluate(
            async (path) => (await fetch(path)).status,
            exportPath,
          );
          assert.ok([403, 404].includes(oldExport));
          assert.equal(
            (await first.query('SELECT count(*)::int n FROM kidbot.job_result')).rows[0].n,
            0,
          );
        } finally {
          await device.close();
          await parent.close();
          await browser.close();
        }
      },
    );
  },
);
