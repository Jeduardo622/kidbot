import { digest } from './deviceDelivery.js';
export { digest, validSecret, secret, validateKeys, type DeliveredCredentials } from './deviceDelivery.js';
import { randomInt } from 'node:crypto';
import { isIP } from 'node:net';
import type { Pool, PoolClient } from 'pg';
import { withControlTransaction } from './controlStore.js';
import { ControlError } from './controlHttp.js';
import type { DeviceLifetimePolicy } from './deviceGrants.js';

export interface PairingOptions {
  pool: Pool;
  now: () => number;
  keys: { digest: Buffer; envelope: Buffer };
  lifetimes?: DeviceLifetimePolicy;
  /** Server release policy for an unlinked bootstrap, including the
   * pre-consent operational identifiers required by that flow. */
  canBootstrap: () => Promise<boolean>;
  /** Check the approved environment, current consent scope and actual
   * processor configuration in this authoritative transaction. */
  allowRenewal: (client: PoolClient, parentId: string, childId: string, nowMs: number) => Promise<boolean>;
}

export const deviceCookies = {
  bootstrap: '__Host-kb-bootstrap',
  start: '__Host-kb-pair-start',
  confirm: '__Host-kb-confirm',
  device: '__Host-kb-device',
  session: '__Host-kb-play',
} as const;
export const denied = () => new ControlError(403, 'access_revoked');
export const unavailable = () => new ControlError(409, 'activation_unavailable');
export const fiveMinutes = 300000;
export const codeAlphabet = 'BCDFGHJKLMNPQRSTVWXZ';
export function generateCode() {
  return Array.from({ length: 10 }, () => codeAlphabet[randomInt(codeAlphabet.length)]!).join('');
}

export const colors = ['blue', 'red', 'green', 'gold', 'pink', 'purple', 'orange', 'silver'] as const;
export const animals = ['fox', 'owl', 'otter', 'panda', 'rabbit', 'seal', 'turtle', 'whale'] as const;
export const phrase = (color: number, animal: number) => colors[color] + ' ' + animals[animal];

// Only the immediate socket peer is supplied. IPv4 peers share a /24;
// IPv6 peers share a /64. The store retains only a domain-separated digest.
function networkPrefix(address: string) {
  const lower = address.toLowerCase();
  const v4 = lower.startsWith('::ffff:') ? lower.slice(7) : lower;
  if (isIP(v4) === 4) return '4/' + v4.split('.').slice(0, 3).join('.');
  if (isIP(lower) !== 6 || lower.includes('%')) return 'unknown';
  const canonical = new URL('http://[' + lower + ']').hostname.slice(1, -1);
  const [head, tail] = canonical.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const words = [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  if (words.slice(0, 5).every((word) => word === '0') && words[5] === 'ffff') {
    const high = parseInt(words[6]!, 16);
    return '4/' + [high >> 8, high & 255, parseInt(words[7]!, 16) >> 8].join('.');
  }
  return '6/' + words.slice(0, 4).join(':');
}

export async function charge(
  options: PairingOptions,
  kind: 'start' | 'lookup',
  principal: string,
  peer: string,
  transaction?: PoolClient,
) {
  const buckets: [string, string, number, number][] =
    kind === 'start'
      ? [
          ['start-bootstrap', principal, 3600000, 6],
          ['start-network', networkPrefix(peer), 3600000, 20],
        ]
      : [
          ['lookup-parent', principal, 600000, 5],
          ['lookup-network', networkPrefix(peer), 600000, 10],
          ['lookup-global', 'global', 60000, 100],
        ];
  const update = async (client: PoolClient) => {
    for (const [name, value, window, cap] of buckets) {
      const response = await client.query<{ ok: boolean }>(
        'SELECT kidbot.charge_pairing_budget($1,$2,$3,$4) AS ok',
        [digest(options, name, value), options.now(), window, cap],
      );
      if (!response.rows[0]?.ok) throw new ControlError(429, 'rate_limited');
    }
  };
  if (transaction) await update(transaction);
  else await withControlTransaction(options.pool, update);
}
