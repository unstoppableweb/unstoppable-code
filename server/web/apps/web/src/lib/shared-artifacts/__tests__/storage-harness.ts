// Runs the shared artifact golden on every object storage backend (CAN-8115).
// A helper, not a test file. `gcs` is the hosted default path over the
// golden's `FakeBucket`; `local` is a fresh temporary directory; `s3` is the
// in-memory client from `object-storage/__tests__/fake-s3.ts`.
//
// Counting happens at the port (`observe`), so the S3 conditional-write probe
// stays out of `storage.saves`. Anything that would hand a client a storage
// URL is recorded in `storage.forbidden` and throws, and the golden asserts
// the list is empty after every test. Plain functions only, because
// `resetMocks` clears every `jest.fn` between tests; and `import type` only
// for the modules the golden mocks, so loading this file from a mock factory
// does not re-enter it.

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

/** The backend the current test runs on. */
export function activeBackend(): Backend {
  if (active === undefined) throw new Error('No backend is selected.');
  return active;
}

/** Points the object storage port at `backend` for the current test. */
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

/** `describe` once per backend, each test with that backend selected. */
export function describeOnEveryBackend(name: string, body: () => void): void {
  describe.each(BACKENDS)(`${name} [%s]`, (backend) => {
    beforeEach(() => selectBackend(backend));
    afterEach(restoreBackend);
    body();
  });
}

/** Zeroes the counters and empties every backend's storage. */
export function resetStorage(): void {
  storage.saves = 0;
  storage.reads = 0;
  storage.forbidden = [];
  fakeBucket.objects.clear();
  fakeBucket.saves = 0;
  fakeBucket.reads = 0;
  resetFakeS3();
}

/** Whether `objectKey` exists in `backend`'s own storage, read without the port. */
export function landed(backend: Backend, objectKey: string): boolean {
  switch (backend) {
    case 'gcs':
      return fakeBucket.objects.has(objectKey);
    case 'local': {
      if (localDir === undefined) return false;
      // The local backend stores `a/b` as `d.a/o.b` (`backends/local-fs.ts`).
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

/** Records a request for a client-reachable storage URL and refuses it. */
export function forbid(what: string): never {
  storage.forbidden.push(what);
  throw new Error(`Shared artifacts never request ${what}.`);
}

/** The store with counted reads and writes and no client-reachable URLs. */
export function observe(store: ObjectStore): ObjectStore {
  return {
    name: store.name,
    backend: store.backend,
    async put(key, bytes, options) {
      await store.put(key, bytes, options);
      // Resolved puts only: a refused create-only write stored nothing.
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
