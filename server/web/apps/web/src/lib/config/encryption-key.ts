// ---------------------------------------------------------------------------
// The active secret-encryption key, shared by envelope encryption
// (`src/lib/crypto/envelope-encryption.ts`) and the boot check. Moved here
// verbatim (CAN-7958) so the boot bundle does not pull in the crypto module;
// behavior and error messages are unchanged.
// ---------------------------------------------------------------------------

import { ENCRYPTION_KEY_PREFIX } from './env-schema';

export const KEY_ENV_PREFIX = ENCRYPTION_KEY_PREFIX;
export const ACTIVE_VERSION_ENV = 'SECRET_ENCRYPTION_ACTIVE_VERSION';
export const MASTER_KEY_BYTES = 32;

export type EncryptionEnv = Record<string, string | undefined>;

/** `"1"`, `"v1"` or `"V1"` → `"v1"`. Throws on anything else. */
export function normalizeKeyVersion(raw: string): string {
  const trimmed = raw.trim();
  const withoutPrefix =
    trimmed.startsWith('v') || trimmed.startsWith('V')
      ? trimmed.slice(1)
      : trimmed;
  const parsed = Number(withoutPrefix);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(
      `Invalid secret encryption key version: ${JSON.stringify(raw)}`,
    );
  }
  return `v${parsed}`;
}

/** The active key version; `SECRET_ENCRYPTION_ACTIVE_VERSION`, default 1. */
export function resolveActiveKeyVersion(env: EncryptionEnv): string {
  const raw = env[ACTIVE_VERSION_ENV]?.trim();
  return normalizeKeyVersion(raw && raw.length > 0 ? raw : '1');
}

/** The env name holding the key for `keyVersion` (`"v2"` → `…_V2`). */
export function keyEnvName(keyVersion: string): string {
  return `${KEY_ENV_PREFIX}${keyVersion.slice(1)}`;
}

/** The decoded key for `keyVersion`. Throws when missing or the wrong length. */
export function readMasterKey(env: EncryptionEnv, keyVersion: string): Buffer {
  const envName = keyEnvName(keyVersion);
  const encoded = env[envName]?.trim();
  if (!encoded) {
    throw new Error(`Missing secret encryption key ${envName}`);
  }
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== MASTER_KEY_BYTES) {
    throw new Error(
      `${envName} must be a base64-encoded ${MASTER_KEY_BYTES}-byte key`,
    );
  }
  return key;
}

/**
 * Why the active key is unusable, or null when it is usable. The messages
 * name settings only, never a value, so the boot check can print them.
 */
export function activeEncryptionKeyProblem(
  env: EncryptionEnv,
): { setting: string; reason: string } | null {
  let version: string;
  try {
    version = resolveActiveKeyVersion(env);
  } catch {
    return {
      setting: ACTIVE_VERSION_ENV,
      reason: 'must be a positive integer, optionally prefixed with v',
    };
  }
  const setting = keyEnvName(version);
  const encoded = env[setting]?.trim();
  if (!encoded) return { setting, reason: 'is not set' };
  if (Buffer.from(encoded, 'base64').length !== MASTER_KEY_BYTES) {
    return {
      setting,
      reason: `must be a base64-encoded ${MASTER_KEY_BYTES}-byte key`,
    };
  }
  return null;
}
