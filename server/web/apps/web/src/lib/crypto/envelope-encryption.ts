// ---------------------------------------------------------------------------
// Envelope encryption (generic core) — Node-only.
//
// AES-256-GCM with a per-row HKDF-SHA256 subkey derived from a versioned
// master key. Originally extracted from the telemetry secret-encryption helper
// (CAN-401) so multiple domains (telemetry bodies, OAuth-link tokens) can share
// one audited crypto core. The caller supplies the AAD string that binds the
// ciphertext to its owner scope; each domain owns its own AAD builder.
//
// Server-only: imports `node:crypto`. MUST NOT be imported by the protocol
// package or the renderer.
//
// Scheme per envelope (then base64):
//   salt(16) ‖ nonce(12) ‖ authTag(16) ‖ ciphertext
//
// The per-row data key is HKDF(masterKey, salt, info = `${keyVersion}<US>${aad}` (US = U+001F)),
// and the same `aad` is bound as GCM additional authenticated data. A random
// 96-bit nonce combined with a fresh per-row HKDF data key means a (key,
// nonce) pair is never reused even on a nonce collision.
// ---------------------------------------------------------------------------

import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import {
  normalizeKeyVersion,
  readMasterKey as getMasterKey,
  resolveActiveKeyVersion,
  type EncryptionEnv,
} from '../config/encryption-key';

const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const DATA_KEY_BYTES = 32;

/**
 * C0 Unit Separator (U+001F) between structured fields in both the HKDF
 * info and the row AAD. A non-printable control character keeps field
 * boundaries unambiguous and collision-free against arbitrary contents.
 */
const FIELD_SEPARATOR = '\u001f';
const INFO_SEPARATOR = FIELD_SEPARATOR;

/** Shared AAD field separator, re-exported for domain-specific AAD builders. */
export const AAD_FIELD_SEPARATOR = FIELD_SEPARATOR;

export type { EncryptionEnv };

export interface EncryptSecretResult {
  envelope: string;
  keyVersion: string;
}

function deriveDataKey(
  masterKey: Buffer,
  salt: Buffer,
  keyVersion: string,
  aad: string,
): Buffer {
  const info = Buffer.from(`${keyVersion}${INFO_SEPARATOR}${aad}`, 'utf8');
  return Buffer.from(hkdfSync('sha256', masterKey, salt, info, DATA_KEY_BYTES));
}

/**
 * Keyed (HMAC-SHA256) hash of `input`, domain-separated by `context`, using a
 * subkey derived from the active envelope master key. Unlike a bare SHA-256,
 * the digest cannot be brute-forced or dictionary-attacked from a DB-only
 * compromise without the master key, so it is safe to store beside
 * envelope-encrypted plaintext (e.g. a low-entropy search query). It is still
 * deterministic for the same `(input, context)` under a given key version, so
 * equal inputs collide for grouping/dedup. Requires the selected master key to
 * be configured (same precondition as {@link encryptSecret}).
 *
 * The digest is derived from a specific master-key version. Because the subkey
 * depends on that master key, hashes computed under different versions do not
 * match, so any grouping/dedup consumer must scope comparisons to a single key
 * version. `keyVersion` defaults to the active version; callers that persist an
 * envelope alongside the hash should pass the envelope's `keyVersion` so the two
 * stay pinned to the same version even if the active version rotates between
 * calls, and can record that single version for both.
 */
export function keyedHashHex(
  input: string,
  context: string,
  env: EncryptionEnv = process.env,
  keyVersion: string = resolveActiveKeyVersion(env),
): string {
  const masterKey = getMasterKey(env, normalizeKeyVersion(keyVersion));
  const macKey = Buffer.from(
    hkdfSync(
      'sha256',
      masterKey,
      Buffer.alloc(0),
      Buffer.from(`hmac${INFO_SEPARATOR}${context}`, 'utf8'),
      DATA_KEY_BYTES,
    ),
  );
  return createHmac('sha256', macKey).update(input, 'utf8').digest('hex');
}

/**
 * Encrypt `plaintext` for storage. Returns the base64 envelope and the
 * `keyVersion` that selected the master key (persist both on the row).
 */
export function encryptSecret(
  plaintext: string,
  aad: string,
  env: EncryptionEnv = process.env,
): EncryptSecretResult {
  const keyVersion = resolveActiveKeyVersion(env);
  const masterKey = getMasterKey(env, keyVersion);
  const salt = randomBytes(SALT_BYTES);
  const nonce = randomBytes(NONCE_BYTES);
  const dataKey = deriveDataKey(masterKey, salt, keyVersion, aad);

  const cipher = createCipheriv('aes-256-gcm', dataKey, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  const envelope = Buffer.concat([salt, nonce, tag, ciphertext]).toString(
    'base64',
  );
  return { envelope, keyVersion };
}

/**
 * Decrypt a stored envelope. Throws if the key version is unavailable, the
 * envelope is malformed, or the AAD/ciphertext was tampered with.
 */
export function decryptSecret(
  envelope: string,
  keyVersion: string,
  aad: string,
  env: EncryptionEnv = process.env,
): string {
  const normalizedVersion = normalizeKeyVersion(keyVersion);
  const masterKey = getMasterKey(env, normalizedVersion);
  const buffer = Buffer.from(envelope, 'base64');
  const minLength = SALT_BYTES + NONCE_BYTES + TAG_BYTES;
  if (buffer.length < minLength) {
    throw new Error('Malformed secret envelope');
  }

  const salt = buffer.subarray(0, SALT_BYTES);
  const nonce = buffer.subarray(SALT_BYTES, SALT_BYTES + NONCE_BYTES);
  const tag = buffer.subarray(
    SALT_BYTES + NONCE_BYTES,
    SALT_BYTES + NONCE_BYTES + TAG_BYTES,
  );
  const ciphertext = buffer.subarray(SALT_BYTES + NONCE_BYTES + TAG_BYTES);

  const dataKey = deriveDataKey(masterKey, salt, normalizedVersion, aad);
  const decipher = createDecipheriv('aes-256-gcm', dataKey, nonce);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString('utf8');
}

/**
 * The active key version that {@link encryptSecret} would select for a new
 * envelope (e.g. `v1`). Never throws — it normalizes the configured version or
 * defaults to `v1`; it does not check that the master key is present (use
 * {@link isEncryptionConfigured} for that). Callers that reuse a stored envelope
 * only when it was written under the current active key compare against this.
 */
export function getActiveKeyVersion(env: EncryptionEnv = process.env): string {
  return resolveActiveKeyVersion(env);
}

/**
 * Whether encryption-at-rest is configured (the active master key is present).
 * Callers that must degrade gracefully to plaintext when the key is absent
 * (e.g. local dev) check this before {@link encryptSecret} instead of catching
 * its throw.
 */
export function isEncryptionConfigured(
  env: EncryptionEnv = process.env,
): boolean {
  try {
    getMasterKey(env, resolveActiveKeyVersion(env));
    return true;
  } catch {
    return false;
  }
}
