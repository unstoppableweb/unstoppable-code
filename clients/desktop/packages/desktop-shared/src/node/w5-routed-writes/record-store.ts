import {
  createW5CommitLogFileStore,
  type W5CommitLogFileStore,
} from '@canopy/core-runtime/node/w5/commit-log-file-store';
import {
  createW5RecordHostPort,
  type W5RecordPortTransport,
} from '@canopy/core-runtime/node/w5/record-port';
import {
  admitStorageWrite,
  createStorageAuthorityAdmission,
  withStorageAuthorityAdmission,
  type StorageAuthorityAdmission,
  withStorageAdmission,
} from '@canopy/execution-engine/node/lib/storage-admission';
import type { W5StorageAdmission } from '@canopy/core-runtime/node/w5/storage-binding';
import { W5_RECORD_NAMESPACES } from './selector';

export type { W5CommitLogFileStore, W5RecordPortTransport };

export interface W5RoutedRecordStoreOptions {
  readonly transport: W5RecordPortTransport;
  readonly root: string;
  readonly warn: (message: string, context: Record<string, unknown>) => void;
}

export interface W5RoutedRecordStore {
  readonly store: W5CommitLogFileStore;
  close(): void;
}

export function openW5RoutedRecordStore(
  options: W5RoutedRecordStoreOptions,
): ScopedW5RoutedRecordStore {
  return createScopedW5RoutedRecordStore(options);
}

export const admitRoutedW5Storage: W5StorageAdmission = (targets, operation) =>
  withStorageAuthorityAdmission(W5_RECORD_NAMESPACES, () =>
    withStorageAdmission(targets, operation),
  );

function createRoutedStore(
  options: W5RoutedRecordStoreOptions,
  admission: StorageAuthorityAdmission,
): W5CommitLogFileStore {
  const { root, warn } = options;
  const port = createW5RecordHostPort({
    root,
    transport: options.transport,
    onUnserved: ({ operation, reason }) => {
      if (reason === 'limit-exceeded')
        warn('W5 record unserved', { operation, reason });
    },
  });
  const store = createW5CommitLogFileStore({
    getHost: () => port,
    warn,
    readFile: (path) => port.readFile(path),
    readFileForCommit: (path) => port.readFile(path, true),
    admit: (targets, operation) =>
      admission.run(() => withStorageAdmission(targets, operation)),
    admitWrite: (target, write) => admitStorageWrite(target, write),
    assertWrite: () => undefined,
  });
  return store;
}

export interface ScopedW5RoutedRecordStore extends W5RoutedRecordStore {
  run<T>(operation: (store: W5CommitLogFileStore) => Promise<T>): Promise<T>;
}

export function createScopedW5RoutedRecordStore(
  options: W5RoutedRecordStoreOptions,
): ScopedW5RoutedRecordStore {
  const admission = createStorageAuthorityAdmission(W5_RECORD_NAMESPACES);
  let active = true;
  const live = <T>(run: () => Promise<T>): Promise<T> =>
    active ? run() : Promise.reject(new Error('Authority admission retired'));
  const source = options.transport;
  const transport: W5RecordPortTransport = {
    ...source,
    capture: (request) => live(() => source.capture(request)),
    recovery: () => live(() => source.recovery()),
    lookupReceipt: (receipt) => live(() => source.lookupReceipt(receipt)),
    listReservations: () => live(() => source.listReservations()),
    commit: (request) => live(() => source.commit(request)),
    reserve: (request) => live(() => source.reserve(request)),
    updateReservationDiagnostics: (request) =>
      source.updateReservationDiagnostics(request),
    releaseReservation: (id) => source.releaseReservation(id),
    markReservationRecoveryRequired: (request) =>
      source.markReservationRecoveryRequired(request),
  };
  const store = createRoutedStore({ ...options, transport }, admission);
  return {
    store,
    run: (operation) => admission.run(() => operation(store)),
    close: () => {
      active = false;
      admission.close();
    },
  };
}
