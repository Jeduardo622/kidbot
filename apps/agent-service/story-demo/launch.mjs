import { createLiveWriter, loadPresenterKey } from './live.mjs';
import { startStoryDemo } from './server.mjs';

async function main() {
  if (!process.stdout.isTTY)
    throw new Error('Open an interactive local terminal to see the presenter code.');
  const writer = createLiveWriter(loadPresenterKey());
  const demo = await startStoryDemo({ writer });
  console.log('Open ' + demo.origin);
  console.log('Presenter code: ' + demo.code);
  console.log('Press Ctrl+C to close the studio.');
  const stop = () => {
    void demo.close().catch(() => {
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
