// ---------------------------------------------------------------------------
// Object storage and image moderation settings (CAN-7960).
//
// The one reader of the `CANOPY_STORAGE_*` and `CANOPY_IMAGE_MODERATION`
// settings. `readSetting` does not apply a schema `default`, so the per-profile
// defaults are applied here with `activeProfile`. Lives in `src/lib/config/`
// because `env.ts` validates with it and the boot-check bundle may only load
// files from this directory. Dependency-free apart from the schema and
// `env.ts`'s readers: no Node built-ins, so the boot bundle stays small.
// ---------------------------------------------------------------------------

import { activeProfile, readSetting, type EnvSource } from './env';

export const STORAGE_BACKENDS = ['gcs', 's3', 'local'] as const;
export type StorageBackend = (typeof STORAGE_BACKENDS)[number];

export const IMAGE_MODERATION_MODES = ['vision', 'off'] as const;
export type ImageModerationMode = (typeof IMAGE_MODERATION_MODES)[number];

/** Where the local backend keeps objects when `CANOPY_STORAGE_LOCAL_DIR` is unset. */
export const DEFAULT_LOCAL_STORAGE_DIR = '.data/storage';
export const DEFAULT_S3_REGION = 'us-east-1';

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

export class InvalidStorageSettingError extends Error {
  override readonly name = 'InvalidStorageSettingError';
  constructor(setting: string, allowed: readonly string[]) {
    super(`${setting} must be one of ${allowed.join(', ')}.`);
  }
}

function isOneOf<T extends string>(
  values: readonly T[],
  value: string,
): value is T {
  return values.some((candidate) => candidate === value);
}

/**
 * The active storage backend: `CANOPY_STORAGE_BACKEND`, or `gcs` under
 * `hosted` and `local` under `selfhost`. Throws on an unknown value or
 * profile; the boot check refuses both before a request gets here.
 */
export function resolveStorageBackend(
  env: EnvSource = process.env,
): StorageBackend {
  const value = readSetting('CANOPY_STORAGE_BACKEND', env);
  if (value === undefined) {
    return activeProfile(env) === 'selfhost' ? 'local' : 'gcs';
  }
  if (!isOneOf(STORAGE_BACKENDS, value)) {
    throw new InvalidStorageSettingError(
      'CANOPY_STORAGE_BACKEND',
      STORAGE_BACKENDS,
    );
  }
  return value;
}

/**
 * The image moderation mode: `CANOPY_IMAGE_MODERATION`, or `vision` under
 * `hosted` and `off` under `selfhost`.
 */
export function resolveImageModeration(
  env: EnvSource = process.env,
): ImageModerationMode {
  const value = readSetting('CANOPY_IMAGE_MODERATION', env);
  if (value === undefined) {
    return activeProfile(env) === 'selfhost' ? 'off' : 'vision';
  }
  if (!isOneOf(IMAGE_MODERATION_MODES, value)) {
    throw new InvalidStorageSettingError(
      'CANOPY_IMAGE_MODERATION',
      IMAGE_MODERATION_MODES,
    );
  }
  return value;
}

/**
 * The explicit local storage directory, or undefined for the relative
 * default ({@link DEFAULT_LOCAL_STORAGE_DIR} under the working directory).
 * The backend resolves it; this module stays free of `node:path`.
 */
export function readLocalStorageDir(
  env: EnvSource = process.env,
): string | undefined {
  return readSetting('CANOPY_STORAGE_LOCAL_DIR', env);
}

/** POSIX or Windows absolute path, checked without `node:path`. */
export function isAbsoluteStoragePath(value: string): boolean {
  return (
    value.startsWith('/') ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith('\\\\')
  );
}

export interface S3StorageSettings {
  /** Unset means AWS. */
  readonly endpoint: string | undefined;
  readonly region: string;
  readonly bucket: string | undefined;
  readonly accessKeyId: string | undefined;
  readonly secretAccessKey: string | undefined;
  readonly forcePathStyle: boolean;
}

/** The S3-compatible settings. Never logged: the secret is in here. */
export function readS3StorageSettings(
  env: EnvSource = process.env,
): S3StorageSettings {
  const forcePathStyle = readSetting('CANOPY_STORAGE_S3_FORCE_PATH_STYLE', env);
  return {
    endpoint: readSetting('CANOPY_STORAGE_S3_ENDPOINT', env),
    region: readSetting('CANOPY_STORAGE_S3_REGION', env) ?? DEFAULT_S3_REGION,
    bucket: readSetting('CANOPY_STORAGE_S3_BUCKET', env),
    accessKeyId: readSetting('CANOPY_STORAGE_S3_ACCESS_KEY_ID', env),
    secretAccessKey: readSetting('CANOPY_STORAGE_S3_SECRET_ACCESS_KEY', env),
    forcePathStyle:
      forcePathStyle !== undefined &&
      TRUE_VALUES.has(forcePathStyle.toLowerCase()),
  };
}

/** The S3 settings an `s3` backend cannot run without. */
export const S3_REQUIRED_SETTINGS = [
  'CANOPY_STORAGE_S3_BUCKET',
  'CANOPY_STORAGE_S3_ACCESS_KEY_ID',
  'CANOPY_STORAGE_S3_SECRET_ACCESS_KEY',
] as const;

/** Every `CANOPY_STORAGE_S3_*` setting, for the inactive-backend warning. */
export const S3_SETTINGS = [
  'CANOPY_STORAGE_S3_ENDPOINT',
  'CANOPY_STORAGE_S3_REGION',
  'CANOPY_STORAGE_S3_BUCKET',
  'CANOPY_STORAGE_S3_ACCESS_KEY_ID',
  'CANOPY_STORAGE_S3_SECRET_ACCESS_KEY',
  'CANOPY_STORAGE_S3_FORCE_PATH_STYLE',
] as const;

/**
 * Whether transcript archive and export may use a `local` or `s3` store.
 * Ignored on `gcs`, where `GCS_TRANSCRIPT_ARCHIVE_BUCKET` decides.
 */
export function readStorageTranscriptsEnabled(
  env: EnvSource = process.env,
): boolean {
  const value = readSetting('CANOPY_STORAGE_TRANSCRIPTS_ENABLED', env);
  return value !== undefined && TRUE_VALUES.has(value.toLowerCase());
}
