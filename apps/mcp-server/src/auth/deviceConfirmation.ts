import type { Pool, PoolClient } from 'pg';
import { withControlTransaction } from './controlStore.js';
import {
  consumeApprovedDeviceInTransaction,
  deviceLifetimeDefaults,
  type DeviceLifetimePolicy,
} from './deviceGrants.js';
import {
  digest,
  findDelivery,
  liveGrant,
  remember,
  replay,
  secret,
  validateKeys,
  type DeviceDeliveryOptions,
} from './deviceDelivery.js';

interface ConfirmationOptions extends DeviceDeliveryOptions {
  pool: Pool;
  lifetimes?: DeviceLifetimePolicy;
  /** Local authoritative policy read under the same account/profile locks; throw on denial or outage. */
  authorizeDelivery(client: PoolClient, parentId: string, childId: string, nowMs: number): Promise<void>;
}
interface ConfirmationIntent {
  bootstrapDigest: Buffer;
  confirmationDigest: Buffer;
  expectedVersion: number;
  requestKey: string;
}

/** Issue and seal the original cookies within one transaction. Only the same bootstrap,
 * physical confirmation, revision and request key may retrieve them during response-loss recovery.
 */
export async function confirmApprovedDevice(options: ConfirmationOptions, input: ConfirmationIntent) {
  validateKeys(options.keys);
  const { bootstrapDigest, confirmationDigest, expectedVersion, requestKey } = input;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(requestKey))
    throw new Error('Invalid confirmation key');
  return withControlTransaction(options.pool, async (client) => {
    const device = secret(),
      session = secret();
    const issued = await consumeApprovedDeviceInTransaction(
      client,
      {
        bootstrapDigest,
        confirmationDigest,
        expectedVersion,
        newDeviceDigest: digest(options, 'device', device),
        newSessionDigest: digest(options, 'session', session),
      },
      options.now,
      options.lifetimes ?? deviceLifetimeDefaults,
    );
    if (issued) {
      const grant = await liveGrant(client, options, issued.grantId);
      if (!grant?.session_expires_at_ms) throw new Error('Issued device unavailable');
      await options.authorizeDelivery(client, grant.parent_id, grant.child_id, options.now());
      const value = {
        device,
        session,
        version: Number(grant.credential_revision),
        expiresAtMs: Number(grant.session_expires_at_ms),
        grantExpiresAtMs: Number(grant.expires_at_ms),
      };
      await remember(
        client,
        options,
        'activation',
        bootstrapDigest,
        confirmationDigest,
        requestKey,
        expectedVersion,
        grant.id,
        issued.sessionId,
        value,
      );
      return { ...issued, ...value };
    }

    const receipt = await findDelivery(client, 'activation', bootstrapDigest);
    if (!receipt?.confirmation_digest?.equals(confirmationDigest) || receipt.request_key !== requestKey)
      return null;
    const grant = await liveGrant(client, options, receipt.grant_id);
    if (!grant || !grant.session_id) return null;
    await options.authorizeDelivery(client, grant.parent_id, grant.child_id, options.now());
    const value = await replay(options, 'activation', receipt, grant, expectedVersion, requestKey);
    if (!value) return null;
    return {
      ...value,
      activationId: grant.activation_id,
      deviceId: grant.device_id,
      grantId: grant.id,
      sessionId: grant.session_id,
    };
  });
}
