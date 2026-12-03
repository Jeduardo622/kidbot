import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHermeticServiceContext } from './hermetic-service-env.mjs';

if (process.env.NODE_ENV === 'production')
  throw new Error('Local synthetic family setup requires a development host');
const context = await createHermeticServiceContext({ overrides: { NODE_ENV: 'test' } });
try {
  const fixture = fileURLToPath(
    new URL('../apps/mcp-server/test/support/family-console.mjs', import.meta.url),
  );
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), fixture], {
    cwd: context.cwd,
    env: context.env,
    stdio: 'inherit',
    windowsHide: true,
  });
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
} finally {
  await context.cleanup();
}
