import { createInterface } from 'node:readline/promises';
import { withControlStack } from './control-stack.mjs';

await withControlStack(
  async ({ first, now, parentOrigin, playOrigin, pump, verifyPending }) => {
    console.log('Family setup', parentOrigin + '/parent');
    console.log('Play device', playOrigin + '/play');
    console.log(
      'Use invented accounts only. Enter verify or reject after requesting consent. Enter status for aggregate queue counts, pump for cleanup or quit to exit.',
    );
    const lines = createInterface({ input: process.stdin, terminal: false });
    const stop = () => lines.close();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      for await (const command of lines) {
        if (command === 'quit') break;
        if (command === 'pump') await pump();
        if (command === 'status')
          console.table(
            (await first.query('SELECT * FROM kidbot.control_backlog($1)', [now()])).rows,
          );
        if (command === 'verify' || command === 'reject') {
          try {
            await verifyPending(command === 'verify' ? 'verified' : 'rejected');
            console.log('Signed test receipt delivered.');
          } catch {
            console.log('No eligible verification could be delivered.');
          }
        }
      }
    } finally {
      lines.close();
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  },
  { standalone: true },
);
