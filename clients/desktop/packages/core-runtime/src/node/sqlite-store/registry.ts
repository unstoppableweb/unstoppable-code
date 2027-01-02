import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { SqliteStoreError, toSqliteStoreError } from './errors';
import type { SqliteStoreHost } from './host';
import {
  exactPathIdentity,
  foldedPathIdentity,
  isLosslessAbsolutePath,
} from './path-identity';
import type { SqliteStoreDatabaseRef } from './worker-contract';

export interface SqliteStoreRegistration {
  readonly key: string;
  readonly path: string;
}

export type RegisteredDatabase = Pick<
  SqliteStoreDatabaseRef,
  'key' | 'path' | 'identity' | 'exactIdentity'
>;

interface RegisteredHost {
  readonly host: SqliteStoreHost;
  readonly databases: ReadonlyMap<string, RegisteredDatabase>;
}

const hosts = new Map<string, RegisteredHost>();
let quitting: Promise<void> | undefined;

function invalid(): SqliteStoreError {
  return new SqliteStoreError('INVALID_REQUEST', undefined, { step: 'path' });
}

function checkedName(root: string, path: string): string {
  if (typeof path !== 'string' || !isLosslessAbsolutePath(path))
    throw invalid();
  const suffix = relative(root, path);
  const parts = foldedPathIdentity(suffix).split(sep);
  if (
    !suffix ||
    isAbsolute(suffix) ||
    parts[0] === '..' ||
    join(root, suffix) !== path ||
    parts.some((part) => /-(wal|journal|shm)$/.test(part))
  )
    throw invalid();
  return suffix;
}

function requireAvailable(host: SqliteStoreHost): void {
  if (quitting || host.isShutdown())
    throw new SqliteStoreError('STORE_SHUT_DOWN');
  if (hosts.has(host.storeId)) throw new SqliteStoreError('STORE_MISMATCH');
}

function reserveNames(names: string[], identity: string): void {
  for (const suffix of ['', '-wal', '-journal', '-shm'])
    names.push(identity + suffix + sep);
}

function hasOverlap(names: string[]): boolean {
  names.sort();
  return names.some((name, index) => names[index + 1]?.startsWith(name));
}

export async function registerSqliteStoreHost(
  host: SqliteStoreHost,
  registrations: readonly SqliteStoreRegistration[],
): Promise<void> {
  requireAvailable(host);
  const keys = new Set<string>();
  const entries = registrations.map(({ key, path }) => {
    if (
      typeof key !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(key) ||
      keys.has(key)
    )
      throw invalid();
    keys.add(key);
    return { key, path, suffix: checkedName(host.dataRoot, path) };
  });
  const databases = new Map<string, RegisteredDatabase>();
  const names: string[] = [];
  try {
    const root = await exactPathIdentity(host.dataRoot);
    for (const { key, path, suffix } of entries) {
      const exactIdentity = await exactPathIdentity(path);
      if (exactIdentity !== join(root, suffix)) throw invalid();
      const identity = foldedPathIdentity(exactIdentity);
      reserveNames(names, identity);
      databases.set(key, Object.freeze({ key, path, identity, exactIdentity }));
    }
    if (hasOverlap(names)) throw new SqliteStoreError('STORE_MISMATCH');
  } catch (error) {
    throw toSqliteStoreError(error, 'INVALID_REQUEST');
  }
  requireAvailable(host);
  for (const registered of hosts.values()) {
    for (const database of registered.databases.values())
      reserveNames(names, database.identity);
  }
  if (hasOverlap(names)) throw invalid();
  hosts.set(host.storeId, { host, databases });
}

export function registeredDatabase(
  host: SqliteStoreHost,
  key: string,
): RegisteredDatabase {
  if (quitting || host.isShutdown())
    throw new SqliteStoreError('STORE_SHUT_DOWN');
  const entry = hosts.get(host.storeId);
  const database = entry?.host === host ? entry.databases.get(key) : undefined;
  if (!database) throw new SqliteStoreError('INVALID_REQUEST');
  return database;
}

export function registeredFolderDatabaseNames(
  database: RegisteredDatabase,
): readonly string[] {
  const folder = dirname(database.identity);
  const names = new Set<string>();
  for (const { databases } of hosts.values()) {
    for (const sibling of databases.values()) {
      if (dirname(sibling.identity) === folder) {
        names.add(basename(sibling.path));
      }
    }
  }
  return Array.from(names);
}

export function hasRegisteredSqliteStores(): boolean {
  return hosts.size > 0;
}

export function shutdownRegisteredStores(stages: {
  run(name: string, close: () => Promise<void>): Promise<void>;
}): Promise<void> | undefined {
  if (hosts.size) return stages.run('sqlite-stores', shutdownSqliteStoreHosts);
  quitting ??= Promise.resolve();
}

export function shutdownSqliteStoreHosts(): Promise<void> {
  quitting ??= Promise.resolve().then(async (): Promise<void> => {
    const results = await Promise.allSettled(
      Array.from(hosts.values(), ({ host }) => host.shutdown()),
    );
    if (results.some((result) => result.status === 'rejected'))
      throw new SqliteStoreError('STORE_UNAVAILABLE');
  });
  return quitting;
}
