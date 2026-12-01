// Logical store to bucket, prefix or directory mapping (CAN-7960).
//
// | Store               | GCS                                 | Local                     | S3                            |
// | ------------------- | ----------------------------------- | ------------------------- | ----------------------------- |
// | `private`           | `GCS_USER_IMAGES_QUARANTINE_BUCKET` | `<dir>/private`           | `<bucket>/private/`           |
// | `public`            | `GCS_PUBLIC_ASSETS_BUCKET`          | `<dir>/public`            | `<bucket>/public/`            |
// | `shared-containers` | `GCS_SHARED_CONTAINERS_BUCKET`      | `<dir>/shared-containers` | `<bucket>/shared-containers/` |
// | `transcripts`       | `GCS_TRANSCRIPT_ARCHIVE_BUCKET`     | `<dir>/transcripts`       | `<bucket>/transcripts/`       |
//
// Config is resolved on every call, never cached, so a changed environment
// (and every test that changes `process.env` between cases) takes effect.

import {
  readS3StorageSettings,
  readStorageTranscriptsEnabled,
  resolveStorageBackend,
  type StorageBackend,
} from '@/lib/config/storage-settings';
import type { EnvSource } from '@/lib/config/env';
import { getGcsBucketConfig } from '@/lib/uploads/gcs-config';
import type { ObjectStoreName } from './port';
import { STORAGE_PUBLIC_PATH_PREFIX } from './paths';

/** The GCS bucket a logical store maps to. Throws when it is not set. */
export function gcsBucketFor(
  store: ObjectStoreName,
  env: EnvSource = process.env,
): string {
  switch (store) {
    case 'private':
      return getGcsBucketConfig().quarantineBucket;
    case 'public':
      return getGcsBucketConfig().publicBucket;
    case 'shared-containers': {
      const bucket = env.GCS_SHARED_CONTAINERS_BUCKET?.trim();
      if (!bucket) throw new Error('GCS_SHARED_CONTAINERS_BUCKET must be set.');
      return bucket;
    }
    case 'transcripts': {
      // As `getTranscriptArchiveStorageConfig`, over this `env`.
      const bucket = env.GCS_TRANSCRIPT_ARCHIVE_BUCKET?.trim();
      if (!bucket)
        throw new Error('GCS_TRANSCRIPT_ARCHIVE_BUCKET must be set.');
      return bucket;
    }
  }
}

function isSet(env: EnvSource, name: string): boolean {
  return (env[name]?.trim() ?? '') !== '';
}

function isGcsStoreConfigured(store: ObjectStoreName, env: EnvSource): boolean {
  switch (store) {
    case 'private':
    case 'public':
      // `getGcsBucketConfig` needs both buckets for either store.
      return (
        isSet(env, 'GCS_USER_IMAGES_QUARANTINE_BUCKET') &&
        isSet(env, 'GCS_PUBLIC_ASSETS_BUCKET')
      );
    case 'shared-containers':
      return isSet(env, 'GCS_SHARED_CONTAINERS_BUCKET');
    case 'transcripts':
      return isSet(env, 'GCS_TRANSCRIPT_ARCHIVE_BUCKET');
  }
}

function isS3Configured(env: EnvSource): boolean {
  const settings = readS3StorageSettings(env);
  return (
    settings.bucket !== undefined &&
    settings.accessKeyId !== undefined &&
    settings.secretAccessKey !== undefined
  );
}

/**
 * Whether `store` can be used. Synchronous, reads config only, never loads a
 * backend and never throws.
 *
 * On `local` and `s3` the `transcripts` store stays off unless
 * `CANOPY_STORAGE_TRANSCRIPTS_ENABLED` is set: both transcript workers are
 * optional, and turning the store on implicitly would move transcript bodies
 * out of Postgres with no worker running. The flag is ignored on `gcs`.
 */
export function isObjectStoreAvailable(
  store: ObjectStoreName,
  env: EnvSource = process.env,
): boolean {
  let backend: StorageBackend;
  try {
    backend = resolveStorageBackend(env);
  } catch {
    return false;
  }
  if (backend === 'gcs') return isGcsStoreConfigured(store, env);
  if (store === 'transcripts' && !readStorageTranscriptsEnabled(env)) {
    return false;
  }
  return backend === 'local' ? true : isS3Configured(env);
}

/**
 * The server's own origin (`BETTER_AUTH_URL`, trailing slash removed), which
 * the relay and public routes are served on. Throws when it is not set.
 */
export function serverOrigin(env: EnvSource = process.env): string {
  const raw = env.BETTER_AUTH_URL?.trim() ?? '';
  if (raw === '') {
    throw new Error('BETTER_AUTH_URL must be set to issue storage URLs.');
  }
  return raw.replace(/\/+$/, '');
}

/** Encode each key segment for a URL path, keeping the `/` separators. */
export function encodeKeyPath(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/');
}

/** The relay-served public URL for a key, on local and S3. */
export function relayPublicUrl(
  key: string,
  env: EnvSource = process.env,
): string {
  return `${serverOrigin(env)}${STORAGE_PUBLIC_PATH_PREFIX}${encodeKeyPath(key)}`;
}

/** The inverse of {@link relayPublicUrl}; null for any other URL. */
export function keyFromRelayPublicUrl(
  url: string,
  env: EnvSource = process.env,
): string | null {
  let origin: string;
  let parsed: URL;
  try {
    origin = new URL(serverOrigin(env)).origin;
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.origin !== origin || parsed.search !== '' || parsed.hash !== '') {
    return null;
  }
  if (!parsed.pathname.startsWith(STORAGE_PUBLIC_PATH_PREFIX)) return null;
  const rest = parsed.pathname.slice(STORAGE_PUBLIC_PATH_PREFIX.length);
  try {
    const key = rest.split('/').map(decodeURIComponent).join('/');
    return key.length > 0 ? key : null;
  } catch {
    return null;
  }
}
