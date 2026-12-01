// The object storage factory (CAN-7960).
//
// Only the loaded backend module is cached. Bucket config and SDK clients are
// resolved on every call, as the storage modules did before the port, so
// tests that mock `@/lib/gcp/runtime-storage` or change `process.env` between
// cases keep working. Each backend is reached through a literal-specifier
// `import()`, so a self-hosted server never evaluates the Google Cloud SDK.

import type { EnvSource } from '@/lib/config/env';
import {
  resolveStorageBackend,
  type StorageBackend,
} from '@/lib/config/storage-settings';
import type {
  ObjectStore,
  ObjectStoreBackendModule,
  ObjectStoreName,
} from './port';

export type { ObjectStore, ObjectStoreName } from './port';
export { isObjectStoreAvailable } from './config';

const loaded = new Map<StorageBackend, Promise<ObjectStoreBackendModule>>();

function loadBackend(
  backend: StorageBackend,
): Promise<ObjectStoreBackendModule> {
  const cached = loaded.get(backend);
  if (cached) return cached;
  let pending: Promise<ObjectStoreBackendModule>;
  switch (backend) {
    case 'gcs':
      pending = import('./backends/gcs');
      break;
    case 'local':
      pending = import('./backends/local-fs');
      break;
    case 's3':
      pending = import('./backends/s3');
      break;
  }
  // A failed load is retried on the next call rather than cached.
  pending.catch(() => loaded.delete(backend));
  loaded.set(backend, pending);
  return pending;
}

/** The active backend's store for `store`. */
export async function getObjectStore(
  store: ObjectStoreName,
  env: EnvSource = process.env,
): Promise<ObjectStore> {
  const backend = resolveStorageBackend(env);
  const backendModule = await loadBackend(backend);
  return backendModule.openObjectStore(store, env);
}

/** The active backend; throws on an invalid setting. */
export function activeStorageBackend(
  env: EnvSource = process.env,
): StorageBackend {
  return resolveStorageBackend(env);
}
