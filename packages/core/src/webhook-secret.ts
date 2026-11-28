import { randomBytes } from 'node:crypto';

/**
 * Endpoint signing secrets in the Standard Webhooks format: `whsec_` + base64(32 random bytes).
 * The HMAC key is the base64-decoded part after the prefix (see sign/verify in signing.ts).
 */
export const SIGNING_SECRET_PREFIX = 'whsec_';
const SECRET_BYTES = 32;

export function generateSigningSecret(): string {
  return SIGNING_SECRET_PREFIX + randomBytes(SECRET_BYTES).toString('base64');
}
