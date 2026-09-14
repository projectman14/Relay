/**
 * Application-layer encryption for persisted secrets (source/destination
 * signing secrets) — docs/06-SECURITY.md "Secret management": "Preferred
 * persisted representation: ciphertext; encryption key supplied outside
 * the database; decrypt only when required."
 *
 * Uses the existing `ENCRYPTION_KEY` environment configuration (already
 * part of the API's env schema — see `env.ts`) rather than inventing a
 * separate secret-management system. AES-256-GCM: the key is derived from
 * `ENCRYPTION_KEY` via SHA-256 (so operators can supply any sufficiently
 * random string, not only a raw 32-byte key), and ciphertext is stored as
 * `base64(iv || authTag || encrypted)` in a single text column.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const IV_LENGTH_BYTES = 12; // recommended IV size for AES-GCM
const AUTH_TAG_LENGTH_BYTES = 16;

function deriveKey(encryptionKey: string): Buffer {
  return createHash('sha256').update(encryptionKey, 'utf8').digest();
}

/** Encrypts a secret for storage. `plaintext` is never logged by this function. */
export function encryptSecret(plaintext: string, encryptionKey: string): string {
  const key = deriveKey(encryptionKey);
  const iv = randomBytes(IV_LENGTH_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, encrypted]).toString('base64');
}

/**
 * Decrypts a stored secret. Throws if the ciphertext is malformed or the
 * auth tag doesn't verify (wrong key, or the ciphertext was tampered
 * with) — callers must not swallow this into a silent "no verification"
 * fallback, since that would defeat the point of requiring a secret.
 */
export function decryptSecret(ciphertext: string, encryptionKey: string): Buffer {
  const key = deriveKey(encryptionKey);
  const raw = Buffer.from(ciphertext, 'base64');

  if (raw.length < IV_LENGTH_BYTES + AUTH_TAG_LENGTH_BYTES) {
    throw new Error('decryptSecret: ciphertext too short to be valid');
  }

  const iv = raw.subarray(0, IV_LENGTH_BYTES);
  const authTag = raw.subarray(IV_LENGTH_BYTES, IV_LENGTH_BYTES + AUTH_TAG_LENGTH_BYTES);
  const encrypted = raw.subarray(IV_LENGTH_BYTES + AUTH_TAG_LENGTH_BYTES);

  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}
