import type { BigIntStats } from 'node:fs';
import { lstat, open, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { openCheckedFolderForFlush } from './checked-flush';
import {
  SQLITE_STORE_FOUNDATION_VERSION,
  type SqliteStoreDefinition,
} from './definition';
import { SqliteStoreError, toSqliteStoreError } from './errors';
import {
  classifyExistingStoreMetadata,
  FOUNDATION_VERSION,
  META_TABLE,
  OWNERSHIP_MARK_SQL,
  STORE_ID,
} from './metadata';
import { applySqliteStoreMigration } from './migrations';
import { isLosslessAbsolutePath, losslessRealpath } from './path-identity';
import { refuseUnsupportedPlatform } from './platform-gate';
import { createStatementCache } from './statement-cache';
import {
  assertTrustedFileFacts,
  type CheckedFolder,
  CheckedRoot,
  ensureCheckedChainDurable,
  makeTrustedFolders,
  requireSameCheckedChain,
  resolveExistingCheckedChain,
} from './store-root';
import { requireIdleStoreWorker, runStoreTransaction } from './transaction';
import { executeSqliteStoreRead } from './transactions';

interface StoreCreateAuthorization {
  readonly root: CheckedRoot;
  readonly file: string;
  readonly storeId: string;
}

interface StoreOpenOptions {
  readonly platform: PlatformOperatingSystem | undefined;
  readonly root: CheckedRoot;
  readonly dataRoot: string;
  readonly folder: string;
  readonly fileName: string;
  readonly definition: SqliteStoreDefinition;
  readonly now: () => Date;
  readonly createFor?: StoreCreateAuthorization;
  /**
   * Verify the ACL on the checked canonical path and bind the verdict to the
   * observed file identity. Inspect it outside the SQLite host process, for
   * example in a child process. Opening and closing a descriptor on the same
   * inode in the host can release its SQLite POSIX locks across worker threads.
   */
  readonly verifyDarwinFileAcl?: (
    file: string,
    observed: BigIntStats,
  ) => Promise<boolean>;
}

interface WritableStoreConnection {
  readonly db: DatabaseSync;
  readonly readOnly: false;
  readonly schemaVersion: number;
  readonly close: () => Promise<void>;
}

interface ProtectedStoreConnection {
  readonly readOnly: true;
  readonly schemaVersion: number;
  readonly read: (methodName: string, args: unknown) => Promise<unknown>;
  readonly close: () => Promise<void>;
}

type StoreConnection = WritableStoreConnection | ProtectedStoreConnection;
type ProtectedJournalMode = 'delete' | 'wal';

type ProtectedCloseFailure =
  | 'pre_close'
  | 'native_close'
  | 'post_close_side_files'
  | 'post_close_identity';

class ProtectedStoreCloseError extends SqliteStoreError {
  public constructor(
    public readonly failures: readonly ProtectedCloseFailure[],
    public readonly openRefusal: SqliteStoreError | undefined,
  ) {
    super('STORE_UNAVAILABLE');
  }
}

function pathChanged(): SqliteStoreError {
  return new SqliteStoreError('STORE_UNAVAILABLE', undefined, { step: 'path' });
}

function fileAclNotVerified(): SqliteStoreError {
  return new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
    step: 'file_acl',
  });
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === code
  );
}

async function statIfPresent(file: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(file, { bigint: true });
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

async function requireAbsentSideFile(path: string): Promise<void> {
  if ((await statIfPresent(path)) !== undefined) {
    throw new SqliteStoreError('STORE_UNAVAILABLE');
  }
}

async function requireNoSideFiles(file: string): Promise<void> {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    await requireAbsentSideFile(`${file}${suffix}`);
  }
}

async function trustedFile(
  file: string,
  verifyAcl?: StoreOpenOptions['verifyDarwinFileAcl'],
): Promise<BigIntStats> {
  const entry = await lstat(file, { bigint: true });
  if (
    !entry.isFile() ||
    entry.nlink !== 1n ||
    (await losslessRealpath(file)) !== file
  ) {
    throw pathChanged();
  }
  assertTrustedFileFacts(entry.uid, entry.mode);
  if (verifyAcl !== undefined) {
    const trusted = await verifyAcl(file, entry);
    requireSameFile(entry, await lstat(file, { bigint: true }));
    if (trusted !== true) throw fileAclNotVerified();
  }
  return entry;
}

function requireSameFile(before: BigIntStats, after: BigIntStats): void {
  if (
    !before.isFile() ||
    !after.isFile() ||
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.uid !== after.uid ||
    before.gid !== after.gid ||
    before.nlink !== after.nlink ||
    before.mode !== after.mode ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  ) {
    throw pathChanged();
  }
}

function requireTrustedEmptyWal(entry: BigIntStats): void {
  if (!entry.isFile() || entry.nlink !== 1n || entry.size !== 0n) {
    throw pathChanged();
  }
  assertTrustedFileFacts(entry.uid, entry.mode);
}

async function checkProtectedSideFiles(
  file: string,
  journalMode: ProtectedJournalMode | undefined,
  previousWal: BigIntStats | undefined,
): Promise<BigIntStats | undefined> {
  if (journalMode !== 'wal') {
    await requireNoSideFiles(file);
    return undefined;
  }
  await requireAbsentSideFile(`${file}-journal`);
  await requireAbsentSideFile(`${file}-shm`);
  const path = `${file}-wal`;
  const observed = await statIfPresent(path);
  if (observed === undefined) return previousWal;
  requireTrustedEmptyWal(observed);
  if ((await losslessRealpath(path)) !== path) throw pathChanged();
  const confirmed = await lstat(path, { bigint: true });
  requireTrustedEmptyWal(confirmed);
  requireSameFile(observed, confirmed);
  if (previousWal !== undefined) requireSameFile(previousWal, confirmed);
  return confirmed;
}

// Handles whose pre-close trust check failed are never closed explicitly and
// stay referenced so GC cannot run sqlite3WalClose on an untrusted -wal path.
const quarantinedProtectedStores = new Set<DatabaseSync>();

async function closeProtectedStore(
  db: DatabaseSync,
  file: string,
  checkLive: () => Promise<void>,
  checkIdentity: () => Promise<void>,
  openRefusal?: SqliteStoreError,
): Promise<void> {
  const failures: ProtectedCloseFailure[] = [];
  try {
    await checkLive();
  } catch {
    failures.push('pre_close');
  }
  if (failures.length !== 0) {
    quarantinedProtectedStores.add(db);
    throw new ProtectedStoreCloseError(Object.freeze(failures), openRefusal);
  }
  let nativeClosed = false;
  try {
    db.close();
    nativeClosed = true;
  } catch {
    failures.push('native_close');
  }
  if (nativeClosed) {
    try {
      await requireNoSideFiles(file);
    } catch {
      failures.push('post_close_side_files');
    }
    try {
      await checkIdentity();
    } catch {
      failures.push('post_close_identity');
    }
  }
  if (failures.length !== 0) {
    throw new ProtectedStoreCloseError(Object.freeze(failures), openRefusal);
  }
}

function protectedConnection(
  schemaVersion: number,
  checkLive: () => Promise<void>,
  read: (methodName: string, args: unknown) => unknown,
  close: () => Promise<void>,
): ProtectedStoreConnection {
  let pending: Promise<void> = Promise.resolve();
  let closing: Promise<void> | undefined;
  let trustRefused = false;
  const checkReadTrust = async (): Promise<void> => {
    try {
      await checkLive();
    } catch (error) {
      trustRefused = true;
      throw error;
    }
  };
  return {
    readOnly: true,
    schemaVersion,
    read: (methodName, args): Promise<unknown> => {
      if (closing !== undefined || trustRefused) {
        return Promise.reject(new SqliteStoreError('STORE_UNAVAILABLE'));
      }
      const result = pending.then(async (): Promise<unknown> => {
        if (trustRefused) throw new SqliteStoreError('STORE_UNAVAILABLE');
        await checkReadTrust();
        try {
          return read(methodName, args);
        } finally {
          await checkReadTrust();
        }
      });
      pending = result.then(
        (): void => undefined,
        (): void => undefined,
      );
      return result;
    },
    close: (): Promise<void> => {
      closing ??= pending.then((): Promise<void> => close());
      return closing;
    },
  };
}

async function flushCheckedFolder(folder: CheckedFolder): Promise<void> {
  const handle = await openCheckedFolderForFlush(folder, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function createCheckFailed(): SqliteStoreError {
  return new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
    step: 'create_check',
  });
}

async function createExclusive(
  file: string,
  folder: CheckedFolder,
  onCreated: (entry: BigIntStats) => void,
): Promise<BigIntStats> {
  const handle = await open(file, 'wx', 0o600).catch((error: unknown) => {
    if (hasErrorCode(error, 'EEXIST')) throw createCheckFailed();
    throw error;
  });
  let held: BigIntStats;
  try {
    held = await handle.stat({ bigint: true });
  } catch (error) {
    try {
      await handle.close();
    } catch {
      // Preserve the fstat failure if close also fails.
    }
    throw error;
  }
  try {
    onCreated(held);
    if (held.size !== 0n || (held.mode & 0o7777n) !== 0o600n) {
      throw createCheckFailed();
    }
    await flushCheckedFolder(folder);
    return held;
  } finally {
    await handle.close();
  }
}

function writeOwnershipMark(
  db: DatabaseSync,
  definition: SqliteStoreDefinition,
): void {
  // DELETE mode removes the rollback journal at commit under normal locking.
  requireLockingMode(db, 'NORMAL');
  if (
    db.prepare('PRAGMA main.journal_mode = DELETE').get()?.['journal_mode'] !==
    'delete'
  ) {
    throw new SqliteStoreError('STORE_UNAVAILABLE');
  }
  if (definition.autoVacuum === 'incremental') {
    db.exec('PRAGMA main.auto_vacuum = INCREMENTAL');
  }
  runStoreTransaction(db, () => {
    db.exec(OWNERSHIP_MARK_SQL);
    const insert = db.prepare(
      `INSERT INTO main.${META_TABLE} (key, value) VALUES (?, ?)`,
    );
    insert.run(STORE_ID, definition.id);
    insert.run(FOUNDATION_VERSION, String(SQLITE_STORE_FOUNDATION_VERSION));
    return { value: undefined, commit: true };
  });
}

function requireLockingMode(
  db: DatabaseSync,
  mode: 'NORMAL' | 'EXCLUSIVE',
): void {
  if (
    db.prepare(`PRAGMA main.locking_mode = ${mode}`).get()?.['locking_mode'] !==
    mode.toLowerCase()
  ) {
    throw new SqliteStoreError('STORE_UNAVAILABLE');
  }
}

function configureWritable(
  db: DatabaseSync,
  definition: SqliteStoreDefinition,
): void {
  if (
    db.prepare('PRAGMA main.journal_mode = WAL').get()?.['journal_mode'] !==
    'wal'
  ) {
    throw new SqliteStoreError('STORE_UNAVAILABLE');
  }
  db.exec(`PRAGMA main.cache_size = -${definition.cacheSizeKiB}`);
  db.exec('BEGIN IMMEDIATE; COMMIT');
}

export async function openSqliteStore(
  options: StoreOpenOptions,
): Promise<StoreConnection> {
  const {
    platform,
    root,
    dataRoot,
    folder,
    fileName,
    definition,
    now,
    createFor,
  } = options;
  refuseUnsupportedPlatform(platform);
  const verifyAcl =
    platform === 'darwin' ? options.verifyDarwinFileAcl : undefined;
  if (platform === 'darwin' && verifyAcl === undefined) {
    throw fileAclNotVerified();
  }
  const plan = CheckedRoot.planFor(root, dataRoot, folder);
  const parent = plan.existing[plan.existing.length - 1];
  if (parent === undefined) throw pathChanged();
  const file = join(parent.path, ...plan.missing, fileName);
  if (
    fileName === '' ||
    fileName === '.' ||
    fileName === '..' ||
    basename(fileName) !== fileName ||
    !isLosslessAbsolutePath(file)
  ) {
    throw new SqliteStoreError('INVALID_REQUEST', undefined, { step: 'path' });
  }

  let chain = plan.existing;
  const checkCleanPath = async (): Promise<void> => {
    await requireSameCheckedChain(root, chain);
    // Worker composition must qualify trusted crash recovery for leftover
    // SQLite side files before it connects a product caller to strict open.
    await requireNoSideFiles(file);
  };
  const inspectCleanFile = async (
    acl?: StoreOpenOptions['verifyDarwinFileAcl'],
  ): Promise<BigIntStats> => {
    await checkCleanPath();
    // After the first check, compare against the ACL-verified snapshot.
    return trustedFile(file, acl);
  };

  const creation: { unmarkedFile?: BigIntStats } = {};
  let db: DatabaseSync | undefined;
  let closeProtected:
    | ((openRefusal?: SqliteStoreError) => Promise<void>)
    | undefined;
  try {
    const resolved = await resolveExistingCheckedChain(root, dataRoot, folder);
    chain = resolved.chain;
    const needsCreation =
      !resolved.complete || (await statIfPresent(file)) === undefined;
    let before: BigIntStats;
    let schemaVersion = 0;
    let readOnly = false;
    if (needsCreation) {
      if (
        createFor?.root !== root ||
        createFor.file !== file ||
        createFor.storeId !== definition.id
      ) {
        throw new SqliteStoreError('STORE_WRITE_REFUSED');
      }
      chain = await makeTrustedFolders(root, dataRoot, folder);
      const databaseFolder = chain[chain.length - 1];
      if (
        databaseFolder === undefined ||
        join(databaseFolder.path, fileName) !== file
      ) {
        throw pathChanged();
      }
      await ensureCheckedChainDurable(
        root,
        chain,
        flushCheckedFolder,
        new Map(),
      );
      await checkCleanPath();
      before = await createExclusive(file, databaseFolder, (entry): void => {
        creation.unmarkedFile = entry;
      });
      requireSameFile(before, await inspectCleanFile(verifyAcl));
    } else {
      const databaseFolder = chain[chain.length - 1];
      if (
        databaseFolder === undefined ||
        join(databaseFolder.path, fileName) !== file
      ) {
        throw pathChanged();
      }
      before = await inspectCleanFile(verifyAcl);
      const probe = pathToFileURL(file);
      probe.searchParams.set('mode', 'ro');
      probe.searchParams.set('immutable', '1');
      db = new DatabaseSync(probe, { readOnly: true });
      const metadata = classifyExistingStoreMetadata(
        createStatementCache(db),
        definition,
      );
      db.close();
      db = undefined;
      requireSameFile(before, await inspectCleanFile());

      if (metadata.kind === 'newer_foundation') {
        throw new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
          step: 'foundation_version',
        });
      }
      schemaVersion = metadata.schemaVersion;
      readOnly = metadata.kind === 'newer_schema';
    }

    const url = pathToFileURL(file);
    url.searchParams.set('mode', 'rw');
    db = new DatabaseSync(url, {
      readOnly: false,
      enableForeignKeyConstraints: true,
    });
    if (readOnly) {
      const protectedDb = db;
      const journal: { mode?: ProtectedJournalMode } = {};
      let previousWal: BigIntStats | undefined;
      const checkIdentity = async (): Promise<void> => {
        await requireSameCheckedChain(root, chain);
        requireSameFile(before, await trustedFile(file));
      };
      const checkLive = async (): Promise<void> => {
        try {
          await checkIdentity();
          previousWal = await checkProtectedSideFiles(
            file,
            journal.mode,
            previousWal,
          );
        } catch (error) {
          throw toSqliteStoreError(error, 'STORE_UNAVAILABLE');
        }
      };
      const close = (openRefusal?: SqliteStoreError): Promise<void> =>
        closeProtectedStore(
          protectedDb,
          file,
          checkLive,
          checkIdentity,
          openRefusal,
        );
      closeProtected = close;

      requireSameFile(before, await inspectCleanFile());
      requireLockingMode(protectedDb, 'EXCLUSIVE');
      protectedDb.exec('PRAGMA main.query_only = ON');
      if (
        protectedDb.prepare('PRAGMA main.query_only').get()?.['query_only'] !==
        1
      ) {
        throw new SqliteStoreError('STORE_UNAVAILABLE');
      }
      const mode = protectedDb.prepare('PRAGMA main.journal_mode').get()?.[
        'journal_mode'
      ];
      if (mode !== 'delete' && mode !== 'wal') {
        throw new SqliteStoreError('STORE_UNAVAILABLE');
      }
      journal.mode = mode;
      const live = classifyExistingStoreMetadata(
        createStatementCache(protectedDb),
        definition,
      );
      if (
        live.kind !== 'newer_schema' ||
        live.schemaVersion !== schemaVersion
      ) {
        throw pathChanged();
      }
      await checkLive();
      return protectedConnection(
        live.schemaVersion,
        checkLive,
        (methodName, args): unknown =>
          executeSqliteStoreRead(protectedDb, definition, methodName, args, {
            now,
            readOnly: true,
            newerSchema: true,
          }),
        close,
      );
    }

    requireSameFile(before, await inspectCleanFile());
    db.exec('PRAGMA main.synchronous = FULL');
    if (needsCreation) {
      writeOwnershipMark(db, definition);
      delete creation.unmarkedFile;
      requireIdleStoreWorker(db);
    }
    requireLockingMode(db, 'EXCLUSIVE');
    db.exec('BEGIN EXCLUSIVE');
    try {
      const live = classifyExistingStoreMetadata(
        createStatementCache(db),
        definition,
      );
      if (live.kind === 'newer_foundation') {
        throw new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
          step: 'foundation_version',
        });
      }
      if (live.kind !== 'supported' || live.schemaVersion !== schemaVersion) {
        throw new SqliteStoreError(
          live.kind === 'newer_schema'
            ? 'STORE_READ_ONLY'
            : 'STORE_UNAVAILABLE',
          undefined,
          { step: 'schema_version' },
        );
      }
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Preserve the live classification refusal if rollback is unnecessary.
      }
      throw error;
    }
    configureWritable(db, definition);
    while (schemaVersion < definition.schemaVersion) {
      schemaVersion = applySqliteStoreMigration(
        db,
        definition,
        schemaVersion,
        now,
      );
      requireIdleStoreWorker(db);
    }
    const writableDb = db;
    return {
      db: writableDb,
      readOnly: false,
      schemaVersion,
      close: (): Promise<void> =>
        Promise.resolve().then((): void => {
          writableDb.close();
        }),
    };
  } catch (error) {
    const refusal = toSqliteStoreError(error, 'STORE_UNAVAILABLE');
    if (closeProtected !== undefined) {
      await closeProtected(refusal);
      throw refusal;
    }
    try {
      if (db?.isOpen) db.close();
    } catch {
      throw refusal;
    }
    const { unmarkedFile } = creation;
    if (unmarkedFile?.size === 0n) {
      try {
        await checkCleanPath();
        requireSameFile(unmarkedFile, await lstat(file, { bigint: true }));
        await unlink(file);
      } catch {
        // The file is absent, has changed, or cannot be removed safely.
        throw refusal;
      }
    }
    throw refusal;
  }
}
