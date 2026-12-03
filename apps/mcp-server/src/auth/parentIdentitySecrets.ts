import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { CompactEncrypt, compactDecrypt } from 'jose';

export interface ParentIdentityKeys {
  encryption: Uint8Array;
  index: Uint8Array;
}
export const opaqueHandle = (): string => randomBytes(32).toString('base64url');
export function validateIdentityKeys(keys: ParentIdentityKeys): void {
  if (
    keys.encryption.byteLength !== 32 ||
    keys.index.byteLength !== 32 ||
    Buffer.from(keys.encryption).equals(Buffer.from(keys.index))
  )
    throw new Error('Distinct 256-bit identity keys required');
}
export function blindIndex(keys: ParentIdentityKeys, context: string, value: string): Buffer {
  const key = hkdfSync('sha256', keys.index, '', 'kidbot-parent-v1:' + context, 32);
  return createHmac('sha256', Buffer.from(key)).update(value).digest();
}
export async function sealIdentity(
  keys: ParentIdentityKeys,
  purpose: string,
  value: unknown,
): Promise<string> {
  return new CompactEncrypt(Buffer.from(JSON.stringify(value)))
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM', typ: purpose })
    .encrypt(keys.encryption);
}
export async function openIdentity<T>(keys: ParentIdentityKeys, purpose: string, sealed: string): Promise<T> {
  const { plaintext, protectedHeader } = await compactDecrypt(sealed, keys.encryption, {
    keyManagementAlgorithms: ['dir'],
    contentEncryptionAlgorithms: ['A256GCM'],
  });
  if (protectedHeader.typ !== purpose) throw new Error('Invalid identity envelope');
  return JSON.parse(Buffer.from(plaintext).toString('utf8')) as T;
}
