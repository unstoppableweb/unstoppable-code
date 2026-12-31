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
  pending.catch(() => loaded.delete(backend));
  loaded.set(backend, pending);
  return pending;
}

export async function getObjectStore(
  store: ObjectStoreName,
  env: EnvSource = process.env,
): Promise<ObjectStore> {
  const backend = resolveStorageBackend(env);
  const backendModule = await loadBackend(backend);
  return backendModule.openObjectStore(store, env);
}

export function activeStorageBackend(
  env: EnvSource = process.env,
): StorageBackend {
  return resolveStorageBackend(env);
}
