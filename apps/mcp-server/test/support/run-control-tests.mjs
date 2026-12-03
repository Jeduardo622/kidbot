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
const files = selected.map(name => fileURLToPath(new URL(name, root)));
const context = await createHermeticServiceContext({ overrides: { NODE_ENV: 'test' } });
try {
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--test', ...files],
    { cwd: context.cwd, env: context.env, stdio: 'inherit', windowsHide: true });
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code ?? 1));
  });
} finally {
  await context.cleanup();
}
