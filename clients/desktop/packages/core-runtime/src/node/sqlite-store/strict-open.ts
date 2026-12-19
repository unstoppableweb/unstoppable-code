import type { BigIntStats } from 'node:fs';
import { lstat, open, unlink } from 'node:fs/promises';
import { basename, join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { openCheckedFolderForFlush } from './checked-flush';
import { markOwnershipUncertain } from './connection-state';
import {
  SQLITE_STORE_FOUNDATION_VERSION,
  type SqliteStoreDefinition,
} from './definition';
import { SqliteStoreError, toSqliteStoreError } from './errors';
import type { CopyMainFile } from './main-file-copier';
import {
  classifyExistingStoreMetadata,
  type ExistingStoreMetadata,
  FOUNDATION_VERSION,
  META_TABLE,
  OWNERSHIP_MARK_SQL,
  STORE_ID,
} from './metadata';
import { applySqliteStoreMigration } from './migrations';
import { isLosslessAbsolutePath, losslessRealpath } from './path-identity';
import { refuseUnsupportedPlatform } from './platform-gate';
import {
  copySourceChanged,
  SQLITE_STORE_RECOVERY_FOLDER_PREFIX,
} from './private-image-copy';
import {
  copyRouteRefused,
  type OpenPrefixSteps,
  type RecoveryHooks,
  recoverPrivateImage,
  requireRecoveryHooks,
  requireRecoveryTime,
  type TakeImageGrant,
} from './recovery-copy';
import {
  mapOnChange,
  type OriginalSnapshot,
  type OriginalStep,
  probeStoreOwnership,
  requireSideSnapshot,
  sameFileFacts,
  requireSnapshotSync,
  type SideSnapshot,
  takeStoreInventory,
} from './recovery-inventory';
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

export interface StoreOpenOptions {
  readonly platform: PlatformOperatingSystem | undefined;
  readonly root: CheckedRoot;
  readonly dataRoot: string;
  readonly folder: string;
  readonly fileName: string;
  readonly definition: SqliteStoreDefinition;
  readonly now: () => Date;
  readonly createFor?: StoreCreateAuthorization;
  readonly takeIdentityGrant?: (
    file: string,
    observed: BigIntStats,
  ) => Promise<void>;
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
  /** Copy route only: the process image grant, held for the copy. */
  readonly takeImageGrant?: TakeImageGrant;
  /** Copy route only: the main-file copier port (the host owns the launch). */
  readonly copyMainFile?: CopyMainFile;
  /** Copy route only: milliseconds left in the call's deadline. */
  readonly remainingMs?: () => number;
  /** Copy route only: throws when the call is no longer live. */
  readonly requireCallLive?: () => void;
  /**
   * Store database names in the folder. Required on the copy route; the
   * other routes default to `fileName` alone.
   */
  readonly folderDatabaseNames?: ReadonlySet<string>;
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
  readonly read: (
    methodName: string,
    args: unknown,
    requireLive?: () => void,
  ) => Promise<unknown>;
  readonly close: () => Promise<void>;
}

export type StoreConnection =
  | WritableStoreConnection
  | ProtectedStoreConnection;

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

// Handles whose pre-close trust check failed are never closed explicitly and
// stay referenced so GC cannot run native close on an untrusted path.
const quarantinedProtectedStores = new Set<DatabaseSync>();

async function closeProtectedStore(
  db: DatabaseSync,
  checkSides: () => Promise<void>,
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
      await checkSides();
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
    read: (methodName, args, requireLive): Promise<unknown> => {
      if (closing !== undefined || trustRefused) {
        return Promise.reject(new SqliteStoreError('STORE_UNAVAILABLE'));
      }
      const result = pending.then(async (): Promise<unknown> => {
        if (trustRefused) throw new SqliteStoreError('STORE_UNAVAILABLE');
        await checkReadTrust();
        requireLive?.();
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
  beforeTransaction: () => void,
): void {
  if (
    db.prepare('PRAGMA main.journal_mode = WAL').get()?.['journal_mode'] !==
    'wal'
  ) {
    throw new SqliteStoreError('STORE_UNAVAILABLE');
  }
  db.exec(`PRAGMA main.cache_size = -${definition.cacheSizeKiB}`);
  beforeTransaction();
  db.exec('BEGIN IMMEDIATE; COMMIT');
}

/**
 * The open prefix. The same statements run on the private recovery copy and
 * on the original, so SQLite decides both from the same bytes. The first
 * pager operation is `BEGIN EXCLUSIVE`; `locking_mode` reads nothing.
 */
function runOpenPrefix(
  db: DatabaseSync,
  definition: SqliteStoreDefinition,
  steps: OpenPrefixSteps,
): ExistingStoreMetadata {
  requireLockingMode(db, 'EXCLUSIVE');
  steps.beforeBegin();
  db.exec('BEGIN EXCLUSIVE');
  let metadata: ExistingStoreMetadata;
  try {
    metadata = classifyExistingStoreMetadata(
      createStatementCache(db),
      definition,
    );
    steps.check(metadata);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Preserve the classification refusal if rollback is unnecessary.
    }
    throw error;
  }
  steps.afterCommit();
  configureWritable(db, definition, steps.beforeTransaction);
  return metadata;
}

interface CopyRoute {
  readonly hooks: RecoveryHooks;
  readonly platform: PlatformOperatingSystem;
  readonly wal: BigIntStats;
  readonly names: ReadonlySet<string>;
}

/**
 * Every copy-route option, or `copy_route_refused` before any effect. The
 * copy route needs the folder's full set of database names for its
 * side-file and sibling checks; the default is only the one name.
 */
function requireCopyRoute(
  options: StoreOpenOptions,
  platform: PlatformOperatingSystem | undefined,
  sides: SideSnapshot,
): CopyRoute {
  const hooks = requireRecoveryHooks(options);
  const wal = sides.get('-wal');
  const names = options.folderDatabaseNames;
  if (platform === undefined || wal === undefined || names === undefined) {
    throw copyRouteRefused();
  }
  return { hooks, platform, wal, names };
}

function requireLiveMetadata(
  live: ExistingStoreMetadata,
  schemaVersion: number,
  recovered: boolean,
): void {
  if (recovered) {
    // The live classification must equal the proven copy result.
    if (live.kind !== 'supported' || live.schemaVersion !== schemaVersion) {
      throw new SqliteStoreError('STORE_DAMAGED', undefined, {
        step: 'recovery_live_mismatch',
      });
    }
    return;
  }
  if (live.kind === 'newer_foundation') {
    throw new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
      step: 'foundation_version',
    });
  }
  if (live.kind !== 'supported' || live.schemaVersion !== schemaVersion) {
    throw new SqliteStoreError(
      live.kind === 'newer_schema' ? 'STORE_READ_ONLY' : 'STORE_UNAVAILABLE',
      undefined,
      { step: 'schema_version' },
    );
  }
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
    !isLosslessAbsolutePath(file) ||
    // Recovery folders carry this prefix and count toward the copy limit,
    // so no store may live in one.
    file
      .split(sep)
      .some((part) => part.startsWith(SQLITE_STORE_RECOVERY_FOLDER_PREFIX))
  ) {
    throw new SqliteStoreError('INVALID_REQUEST', undefined, { step: 'path' });
  }

  const folderDatabaseNames =
    options.folderDatabaseNames ?? new Set([fileName]);
  let chain = plan.existing;
  let sides: SideSnapshot = new Map();
  const checkCleanPath = async (): Promise<void> => {
    await requireSameCheckedChain(root, chain);
    await requireSideSnapshot(file, sides);
  };
  const inspectCleanFile = async (
    acl?: StoreOpenOptions['verifyDarwinFileAcl'],
  ): Promise<BigIntStats> => {
    await checkCleanPath();
    // After the first check, compare against the ACL-verified snapshot.
    return trustedFile(file, acl);
  };

  let checkBeforeWrite: () => Promise<void>;
  const creation: { unmarkedFile?: BigIntStats } = {};
  let db: DatabaseSync | undefined;
  let closeProtected:
    | ((openRefusal?: SqliteStoreError) => Promise<void>)
    | undefined;
  try {
    const resolved = await resolveExistingCheckedChain(root, dataRoot, folder);
    chain = resolved.chain;
    const mainEntry = resolved.complete ? await statIfPresent(file) : undefined;
    const inventory = resolved.complete
      ? await takeStoreInventory(file, mainEntry, folderDatabaseNames, (side) =>
          trustedFile(side, verifyAcl),
        )
      : undefined;
    sides = inventory?.sides ?? new Map();
    const needsCreation = mainEntry === undefined;
    // On a recovery route, every read or verification of the original maps a
    // failure through the first snapshot.
    const snapshot: OriginalSnapshot | undefined =
      mainEntry !== undefined &&
      inventory !== undefined &&
      inventory.route !== 'clean'
        ? { file, main: mainEntry, sides }
        : undefined;
    const original = <T>(
      step: OriginalStep,
      fn: () => Promise<T>,
    ): Promise<T> =>
      snapshot === undefined ? fn() : mapOnChange(snapshot, step, fn);
    let before: BigIntStats;
    let schemaVersion = 0;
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
      before = await original('main_trust', () => inspectCleanFile(verifyAcl));
      // The inventory `lstat` is the snapshot; later reads only compare.
      if (mainEntry === undefined || !sameFileFacts(mainEntry, before)) {
        throw inventory?.route === 'clean'
          ? pathChanged()
          : copySourceChanged();
      }
    }
    // The copy route needs every option; they are checked before the
    // identity grant, so this refusal reserves nothing.
    const copyRoute =
      !needsCreation && inventory?.route === 'copy'
        ? requireCopyRoute(options, platform, sides)
        : undefined;
    if (options.takeIdentityGrant !== undefined) {
      await options.takeIdentityGrant(file, before);
      requireSameFile(before, await inspectCleanFile());
    }
    checkBeforeWrite = async (): Promise<void> => {
      requireSameFile(before, await inspectCleanFile());
    };

    let recovered = false;
    let recoveryGateNow = (): void => undefined;
    if (copyRoute !== undefined) {
      await original('probe', async (): Promise<void> => {
        probeStoreOwnership(file, definition);
        await checkBeforeWrite();
      });
      const { hooks, wal } = copyRoute;
      const bytes = before.size + wal.size;
      // The one gate of every recovery step boundary: the snapshot, then the
      // call liveness and the deadline in the same turn.
      recoveryGateNow = (): void => {
        requireSnapshotSync(file, before, sides, copySourceChanged);
        hooks.requireCallLive();
        requireRecoveryTime(hooks.remainingMs, bytes);
      };
      const gateNow = recoveryGateNow;
      schemaVersion = await recoverPrivateImage({
        platform: copyRoute.platform,
        root,
        chain,
        file,
        main: before,
        wal,
        folderDatabaseNames: copyRoute.names,
        hooks,
        ...(verifyAcl === undefined ? {} : { verifyDarwinFileAcl: verifyAcl }),
        gate: (): Promise<void> =>
          original('gate', async (): Promise<void> => {
            await checkBeforeWrite();
            gateNow();
          }),
        gateNow,
        runOpenPrefix: (copy, steps) => runOpenPrefix(copy, definition, steps),
      });
      recovered = true;
    } else if (!needsCreation) {
      const probe = pathToFileURL(file);
      probe.searchParams.set('mode', 'ro');
      probe.searchParams.set('immutable', '1');
      db = new DatabaseSync(probe, { readOnly: true });
      const metadata = classifyExistingStoreMetadata(
        createStatementCache(db),
        definition,
      );
      if (metadata.kind === 'newer_foundation') {
        throw new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
          step: 'foundation_version',
        });
      }
      schemaVersion = metadata.schemaVersion;
      if (metadata.kind === 'newer_schema') {
        const protectedDb = db;
        const checkIdentity = async (): Promise<void> => {
          await requireSameCheckedChain(root, chain);
          requireSameFile(before, await trustedFile(file));
        };
        const checkLive = async (): Promise<void> => {
          try {
            await checkBeforeWrite();
          } catch (error) {
            throw toSqliteStoreError(error, 'STORE_UNAVAILABLE');
          }
        };
        const close = (openRefusal?: SqliteStoreError): Promise<void> =>
          closeProtectedStore(
            protectedDb,
            () => requireSideSnapshot(file, sides),
            checkLive,
            checkIdentity,
            openRefusal,
          );
        closeProtected = close;
        await checkLive();
        return protectedConnection(
          schemaVersion,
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
      db.close();
      db = undefined;
    }

    const url = pathToFileURL(file);
    url.searchParams.set('mode', 'rw');
    await original('live_open', checkBeforeWrite);
    db = await original(
      'live_open',
      (): Promise<DatabaseSync> =>
        Promise.resolve(
          new DatabaseSync(url, {
            readOnly: false,
            enableForeignKeyConstraints: true,
          }),
        ),
    );
    const live = db;
    await original('live_open', checkBeforeWrite);
    if (needsCreation) {
      live.exec('PRAGMA main.synchronous = FULL');
      writeOwnershipMark(live, definition);
      delete creation.unmarkedFile;
      requireIdleStoreWorker(live);
    }
    const liveVersion = schemaVersion;
    // No pager operation before `BEGIN EXCLUSIVE`, so SQLite reads the
    // `-wal` there, after the final gate of the same turn: the deadline, the
    // call liveness and the snapshot. `synchronous` loads the schema, so it
    // runs after the live check.
    await original(
      recovered ? 'live_check' : 'live_open',
      (): Promise<void> => {
        runOpenPrefix(live, definition, {
          beforeBegin: (): void => {
            if (recovered) {
              recoveryGateNow();
            } else if (!needsCreation) {
              requireSnapshotSync(file, before, sides, pathChanged);
            }
          },
          check: (metadata): void => {
            requireLiveMetadata(metadata, liveVersion, recovered);
          },
          afterCommit: (): void => {
            live.exec('PRAGMA main.synchronous = FULL');
          },
          beforeTransaction: (): void => undefined,
        });
        return Promise.resolve();
      },
    );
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
      try {
        await closeProtected(refusal);
      } catch {
        // The typed refusal stays the result. A failed protected close keeps
        // its handle in quarantine.
        markOwnershipUncertain(refusal);
      }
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
