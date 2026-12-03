import { ControlError } from './controlHttp.js';

/** The attestation owner is independent of the data being restored. */
export async function requireServingPermission(attest: () => Promise<boolean>) {
  let ready = false;
  try {
    ready = (await attest()) === true;
  } catch {
    // A missing attestation has the same public response as quarantine.
  }
  if (!ready) throw new ControlError(503, 'policy_unavailable');
}
