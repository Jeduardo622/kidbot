import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHermeticServiceContext } from '../../../../scripts/hermetic-service-env.mjs';

// node-postgres, OIDC clients and dotenv have ambient configuration fallbacks.
// Start the complete test process tree with only the fixture host environment.
const root = new URL('../', import.meta.url);
const eligible = (await readdir(root)).filter(name => /^control-[\w-]+\.test\.mjs$/.test(name)).sort();
const selected = process.argv.length > 2 ? process.argv.slice(2) : eligible;
if (!selected.length || selected.some(name => !eligible.includes(name))) throw new Error('Unknown control test');
// Each database test file starts an actual PostgreSQL cluster. Keep the browser
// in its own batch so a saturated host cannot starve Edge or its profile handles.
const batches = [
  selected.filter(name => name !== 'control-browser.test.mjs'),
  selected.filter(name => name === 'control-browser.test.mjs'),
];
const context = await createHermeticServiceContext({ overrides: { NODE_ENV: 'test',
  ...(process.env.PLAYWRIGHT_BROWSERS_PATH?{PLAYWRIGHT_BROWSERS_PATH:process.env.PLAYWRIGHT_BROWSERS_PATH}:{}) } });
try {
  for (const batch of batches) {
    if (batch.length === 0) continue;
    const files = batch.map(name => fileURLToPath(new URL(name, root)));
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--test',
      '--test-concurrency=3', ...files], { cwd: context.cwd, env: context.env, stdio: 'inherit', windowsHide: true });
    const status = await new Promise((resolve,reject)=>{
      child.once('error',reject);
      child.once('close',code=>resolve(code??1));
    });
    if (status !== 0) { process.exitCode = status; break; }
  }
} finally {
  await context.cleanup();
}
