import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Encryption at rest for endpoint signing secrets: AES-256-GCM.
 *
 * Stored layout (BUILD_SPEC 6.1): iv (12 bytes) | auth tag (16 bytes) | ciphertext.
 * - A fresh random IV per encryption, so the same secret never produces the same bytes twice.
 * - GCM is authenticated: if any stored byte is changed, decryption fails instead of returning garbage.
 * - `context` is bound as additional authenticated data (AAD). We pass the endpoint id, so a ciphertext
 *   copied into another endpoint's row does not decrypt.
 *
 * The key comes from SECRET_ENC_KEY. In production it would live in a KMS (see DECISIONS.md).
 */
const ALGORITHM = 'aes-256-gcm';
export const ENCRYPTION_KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

function assertKey(key: Buffer): void {
  if (key.length !== ENCRYPTION_KEY_BYTES) {
    throw new Error(`encryption key must be ${ENCRYPTION_KEY_BYTES} bytes`);
  }
}

export function encryptSecret(plaintext: string, key: Buffer, context: string): Buffer {
  assertKey(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

/** Throws if the key, the context or any stored byte is wrong. */
export function decryptSecret(stored: Buffer, key: Buffer, context: string): string {
  assertKey(key);
  if (stored.length <= IV_BYTES + TAG_BYTES) throw new Error('stored secret is too short');
  const iv = stored.subarray(0, IV_BYTES);
  const tag = stored.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ciphertext = stored.subarray(IV_BYTES + TAG_BYTES);
  const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(context, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/** The AAD used for an endpoint's signing secret. The worker uses the same value to decrypt (M2). */
export function endpointSecretContext(endpointId: string): string {
  return `endpoint_secret:${endpointId}`;
}
