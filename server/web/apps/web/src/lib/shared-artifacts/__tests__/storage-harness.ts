import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ObjectStore } from '@/lib/object-storage';
import {
  fakeS3ObjectKey,
  fakeS3State,
  resetFakeS3,
} from '../../object-storage/__tests__/fake-s3';
import { fakeBucket } from './fake-store';

export const BACKENDS = ['gcs', 'local', 's3'] as const;
export type Backend = (typeof BACKENDS)[number];

const S3_BUCKET = 'b';

const ENV_KEYS = [
  'CANOPY_WEB_PROFILE',
  'CANOPY_STORAGE_BACKEND',
  'CANOPY_STORAGE_LOCAL_DIR',
  'GCS_SHARED_CONTAINERS_BUCKET',
  'CANOPY_STORAGE_S3_ENDPOINT',
  'CANOPY_STORAGE_S3_REGION',
  'CANOPY_STORAGE_S3_BUCKET',
  'CANOPY_STORAGE_S3_ACCESS_KEY_ID',
  'CANOPY_STORAGE_S3_SECRET_ACCESS_KEY',
  'CANOPY_STORAGE_S3_FORCE_PATH_STYLE',
] as const;

export const storage: {
  saves: number;
  reads: number;
  forbidden: string[];
} = { saves: 0, reads: 0, forbidden: [] };

const saved = new Map<string, string | undefined>();
let localDir: string | undefined;
let active: Backend | undefined;

export function activeBackend(): Backend {
  if (active === undefined) throw new Error('No backend is selected.');
  return active;
}

export function selectBackend(backend: Backend): void {
  saved.clear();
  for (const name of ENV_KEYS) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
  active = backend;
  switch (backend) {
    case 'gcs':
      process.env.GCS_SHARED_CONTAINERS_BUCKET = 'test';
      break;
    case 'local':
      localDir = mkdtempSync(join(tmpdir(), 'canopy-artifacts-'));
      process.env.CANOPY_STORAGE_BACKEND = 'local';
      process.env.CANOPY_STORAGE_LOCAL_DIR = localDir;
      break;
    case 's3':
      process.env.CANOPY_STORAGE_BACKEND = 's3';
      process.env.CANOPY_STORAGE_S3_BUCKET = S3_BUCKET;
      process.env.CANOPY_STORAGE_S3_ACCESS_KEY_ID = 'id';
      process.env.CANOPY_STORAGE_S3_SECRET_ACCESS_KEY = 'secret';
      break;
  }
}

export function restoreBackend(): void {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
  active = undefined;
  if (localDir !== undefined) {
    rmSync(localDir, { recursive: true, force: true });
    localDir = undefined;
  }
}

export function describeOnEveryBackend(name: string, body: () => void): void {
  describe.each(BACKENDS)(`${name} [%s]`, (backend) => {
    beforeEach(() => selectBackend(backend));
    afterEach(restoreBackend);
    body();
  });
}

export function resetStorage(): void {
  storage.saves = 0;
  storage.reads = 0;
  storage.forbidden = [];
  fakeBucket.objects.clear();
  fakeBucket.saves = 0;
  fakeBucket.reads = 0;
  resetFakeS3();
}

export function landed(backend: Backend, objectKey: string): boolean {
  switch (backend) {
    case 'gcs':
      return fakeBucket.objects.has(objectKey);
    case 'local': {
      if (localDir === undefined) return false;
      const segments = objectKey.split('/');
      const leaf = segments.pop() ?? '';
      return existsSync(
        join(
          localDir,
          'shared-containers',
          ...segments.map((segment) => `d.${segment}`),
          `o.${leaf}`,
        ),
      );
    }
    case 's3':
      return fakeS3State.objects.has(
        fakeS3ObjectKey(S3_BUCKET, `shared-containers/${objectKey}`),
      );
  }
}

export function forbid(what: string): never {
  storage.forbidden.push(what);
  throw new Error(`Shared artifacts never request ${what}.`);
}

export function observe(store: ObjectStore): ObjectStore {
  return {
    name: store.name,
    backend: store.backend,
    async put(key, bytes, options) {
      await store.put(key, bytes, options);
      storage.saves += 1;
    },
    get: (key) => store.get(key),
    createReadStream(key, options) {
      storage.reads += 1;
      return store.createReadStream(key, options);
    },
    createWriteStream: (key, options) => store.createWriteStream(key, options),
    head: (key) => store.head(key),
    list: (prefix) => store.list(prefix),
    delete: (key, options) => store.delete(key, options),
    copyTo: (key, options) => store.copyTo(key, options),
    createUploadTarget: async (key) => forbid(`createUploadTarget ${key}`),
    createDownloadTarget: async (key) => forbid(`createDownloadTarget ${key}`),
    publicUrl: (key) => forbid(`publicUrl ${key}`),
    keyFromPublicUrl: (url) => store.keyFromPublicUrl(url),
    nativeUri: (key) => forbid(`nativeUri ${key}`),
  };
}
