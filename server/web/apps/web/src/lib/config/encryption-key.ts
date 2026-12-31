import { ENCRYPTION_KEY_PREFIX } from './env-schema';

export const KEY_ENV_PREFIX = ENCRYPTION_KEY_PREFIX;
export const ACTIVE_VERSION_ENV = 'SECRET_ENCRYPTION_ACTIVE_VERSION';
export const MASTER_KEY_BYTES = 32;

export type EncryptionEnv = Record<string, string | undefined>;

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

export function resolveActiveKeyVersion(env: EncryptionEnv): string {
  const raw = env[ACTIVE_VERSION_ENV]?.trim();
  return normalizeKeyVersion(raw && raw.length > 0 ? raw : '1');
}

export function keyEnvName(keyVersion: string): string {
  return `${KEY_ENV_PREFIX}${keyVersion.slice(1)}`;
}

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
