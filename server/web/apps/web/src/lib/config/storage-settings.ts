import { activeProfile, readSetting, type EnvSource } from './env';

export const STORAGE_BACKENDS = ['gcs', 's3', 'local'] as const;
export type StorageBackend = (typeof STORAGE_BACKENDS)[number];

export const IMAGE_MODERATION_MODES = ['vision', 'off'] as const;
export type ImageModerationMode = (typeof IMAGE_MODERATION_MODES)[number];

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

export function readLocalStorageDir(
  env: EnvSource = process.env,
): string | undefined {
  return readSetting('CANOPY_STORAGE_LOCAL_DIR', env);
}

export function isAbsoluteStoragePath(value: string): boolean {
  return (
    value.startsWith('/') ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith('\\\\')
  );
}

export interface S3StorageSettings {
  readonly endpoint: string | undefined;
  readonly region: string;
  readonly bucket: string | undefined;
  readonly accessKeyId: string | undefined;
  readonly secretAccessKey: string | undefined;
  readonly forcePathStyle: boolean;
}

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

export const S3_REQUIRED_SETTINGS = [
  'CANOPY_STORAGE_S3_BUCKET',
  'CANOPY_STORAGE_S3_ACCESS_KEY_ID',
  'CANOPY_STORAGE_S3_SECRET_ACCESS_KEY',
] as const;

export const S3_SETTINGS = [
  'CANOPY_STORAGE_S3_ENDPOINT',
  'CANOPY_STORAGE_S3_REGION',
  'CANOPY_STORAGE_S3_BUCKET',
  'CANOPY_STORAGE_S3_ACCESS_KEY_ID',
  'CANOPY_STORAGE_S3_SECRET_ACCESS_KEY',
  'CANOPY_STORAGE_S3_FORCE_PATH_STYLE',
] as const;

export function readStorageTranscriptsEnabled(
  env: EnvSource = process.env,
): boolean {
  const value = readSetting('CANOPY_STORAGE_TRANSCRIPTS_ENABLED', env);
  return value !== undefined && TRUE_VALUES.has(value.toLowerCase());
}
