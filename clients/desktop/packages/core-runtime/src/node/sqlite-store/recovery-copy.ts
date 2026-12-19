import type { BigIntStats } from 'node:fs';
import {
  type FileHandle,
  lstat,
  mkdtemp,
  readdir,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import {
  isSqliteStoreError,
  ownSqlitePrimaryCode,
  SqliteStoreError,
  toSqliteStoreError,
} from './errors';
import {
  type CopyMainFile,
  MAIN_FILE_COPY_START_ALLOWANCE_MS,
} from './main-file-copier';
import { MAIN_FILE_COPY_NAME } from './main-file-copier-child';
import type { ExistingStoreMetadata } from './metadata';
import type { CheckedSource } from './private-image-format';
import {
  type CheckedCopyFolder,
  copyFolderChanged,
  copyLimit,
  copySizeLimit,
  copyThroughHandle,
  isPrivateCopyFolder,
  isRecoveryFolderName,
  openCheckedCopyFolder,
  requireDiskReserve,
  requireMadeCopies,
  requireMadeCopiesSync,
  requireMadeNames,
  requireMadeNamesSync,
  SQLITE_STORE_IDENTIFY_COPIES_MAX,
  type SQLITE_STORE_PRIVATE_DB_NAME,
  SQLITE_STORE_RECOVERY_FOLDER_PREFIX,
} from './private-image-copy';
import {
  type CheckedFolder,
  type CheckedRoot,
  hasTrustedFileFacts,
  verifyCheckedChildDirectoryAcl,
} from './store-root';

/*
 * The copy route of strict open (CAN-7173 recovery, design steps 5 to 9).
 * SQLite recovers a byte-exact private copy of the main and the `-wal`; the
 * copy proves only what this SQLite build makes of these bytes. It never
 * authorizes a write on the original: strict open checks the original again.
 */

/** The child writes the name that the discard knows. */
const COPY_NAME: typeof SQLITE_STORE_PRIVATE_DB_NAME = MAIN_FILE_COPY_NAME;
const WAL_COPY_NAME = `${COPY_NAME}-wal`;
const COPY_NAMES: readonly string[] = [COPY_NAME, WAL_COPY_NAME];

/** Main plus `-wal` ceiling of the copy route (named limits L4 and L10). */
export const SQLITE_STORE_RECOVERY_MAX_BYTES = 256n * 1024n * 1024n;
/** A floor for the deadline gate (50 MB/s), not a measured rate. */
const FLOOR_BYTES_PER_MS = 50_000;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/** Waits for the process image grant; resolves to its release. */
export type TakeImageGrant = () => Promise<() => void>;

export interface RecoveryHooks {
  readonly takeImageGrant: TakeImageGrant;
  readonly copyMainFile: CopyMainFile;
  readonly remainingMs: () => number;
  readonly requireCallLive: () => void;
}

/** The steps of the shared open prefix that differ between copy and original. */
export interface OpenPrefixSteps {
  /** After `locking_mode = EXCLUSIVE`, in the turn of `BEGIN EXCLUSIVE`. */
  readonly beforeBegin: () => void;
  /** Inside `BEGIN EXCLUSIVE`, on the classification. */
  readonly check: (metadata: ExistingStoreMetadata) => void;
  /** After the classification `COMMIT`, before the writable configuration. */
  readonly afterCommit: () => void;
  /** Before the second transaction (`BEGIN IMMEDIATE; COMMIT`). */
  readonly beforeTransaction: () => void;
}

export interface PrivateRecoveryRequest {
  readonly platform: PlatformOperatingSystem;
  readonly root: CheckedRoot;
  readonly chain: readonly CheckedFolder[];
  readonly file: string;
  readonly main: BigIntStats;
  readonly wal: BigIntStats;
  readonly folderDatabaseNames: ReadonlySet<string>;
  readonly hooks: RecoveryHooks;
  readonly verifyDarwinFileAcl?: (
    file: string,
    observed: BigIntStats,
  ) => Promise<boolean>;
  /**
   * The one gate of every step boundary, from strict open: the chain, the
   * main and the side files against the inventory snapshot, then the call
   * liveness and the deadline in the same turn. `gateNow` is its synchronous
   * form for a boundary that follows no await.
   */
  readonly gate: () => Promise<void>;
  readonly gateNow: () => void;
  /** Strict open's open prefix: the same statements as on the original. */
  readonly runOpenPrefix: (
    db: DatabaseSync,
    steps: OpenPrefixSteps,
  ) => ExistingStoreMetadata;
}

// A private connection whose close failed stays referenced, so GC never
// runs a native close on it (state P7).
const unclosedRecoveryConnections = new Set<DatabaseSync>();

function refusal(step: string): SqliteStoreError {
  return new SqliteStoreError('STORE_UNAVAILABLE', undefined, { step });
}

function resultDamaged(): SqliteStoreError {
  return new SqliteStoreError('STORE_DAMAGED', undefined, {
    step: 'recovery_result_damaged',
  });
}

export function copyRouteRefused(): SqliteStoreError {
  return refusal('copy_route_refused');
}

/** All copy-route hooks, or `copy_route_refused` (fail closed). */
export function requireRecoveryHooks(
  hooks: Partial<RecoveryHooks>,
): RecoveryHooks {
  const { takeImageGrant, copyMainFile, remainingMs, requireCallLive } = hooks;
  if (
    takeImageGrant === undefined ||
    copyMainFile === undefined ||
    remainingMs === undefined ||
    requireCallLive === undefined
  ) {
    throw copyRouteRefused();
  }
  return { takeImageGrant, copyMainFile, remainingMs, requireCallLive };
}

export function requireRecoveryTime(
  remainingMs: () => number,
  bytes: bigint,
): void {
  const need =
    Number(bytes) / FLOOR_BYTES_PER_MS + MAIN_FILE_COPY_START_ALLOWANCE_MS;
  if (!(remainingMs() >= need)) throw refusal('timeout');
}

/**
 * Only `SQLITE_CORRUPT`, `SQLITE_NOTADB` and a failed `quick_check` mean a
 * damaged result. Every other failure keeps the existing mapping.
 */
export function recoveryResultError(error: unknown): SqliteStoreError {
  if (isSqliteStoreError(error)) return error;
  const code = ownSqlitePrimaryCode(error);
  return code === SQLITE_CORRUPT || code === SQLITE_NOTADB
    ? resultDamaged()
    : toSqliteStoreError(error, 'STORE_UNAVAILABLE');
}

function sameIdentity(left: CheckedSource, right: CheckedSource): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function isCopyFile(entry: BigIntStats): boolean {
  return (
    entry.isFile() &&
    entry.nlink === 1n &&
    hasTrustedFileFacts(entry.uid, entry.mode)
  );
}

/**
 * The one way the recovery path makes an effect (create, open for write,
 * write, copier launch, unlink, rmdir): the gate runs in the same turn as
 * the start of the step. The call's own copy discard passes `ownCopy`, so
 * it is unconditional.
 */
function mutate<T>(gate: () => void, step: () => T): T {
  gate();
  return step();
}

/** The gate of the call's own copy discard. */
function ownCopy(): void {
  // None: a cancel or a spent deadline must not keep the call's own copy.
}

function succeeded(work: Promise<void>): Promise<boolean> {
  return work.then(
    (): boolean => true,
    (): boolean => false,
  );
}

function lstatOrNone(path: string): Promise<BigIntStats | undefined> {
  return lstat(path, { bigint: true }).catch((): undefined => undefined);
}

/**
 * Discards the call's own recovery folder. The one rule: only a creation
 * that this call recorded, with the identity taken at the creation, is
 * removed, and its identity is checked again right before the removal. An
 * entry with no record, or any other entry, leaves the folder in place (a
 * leftover, named limit L16). It never deletes recursively. A file-system
 * failure returns false.
 */
async function removeOwnFolder(
  path: string,
  folder: BigIntStats,
  made: ReadonlyMap<string, CheckedSource>,
): Promise<boolean> {
  const names = await readdir(path).catch((): undefined => undefined);
  if (names === undefined || names.some((name) => !COPY_NAMES.includes(name))) {
    return false;
  }
  const files: (readonly [string, BigIntStats])[] = [];
  for (const name of names) {
    const entry = await lstatOrNone(join(path, name));
    const known = made.get(name);
    if (
      entry === undefined ||
      known === undefined ||
      !isCopyFile(entry) ||
      !sameIdentity(known, entry)
    ) {
      return false;
    }
    files.push([name, entry]);
  }
  for (const [name, entry] of files) {
    const now = await lstatOrNone(path);
    const file = await lstatOrNone(join(path, name));
    if (
      now === undefined ||
      file === undefined ||
      !sameIdentity(now, folder) ||
      !isPrivateCopyFolder(now) ||
      !sameIdentity(file, entry) ||
      !isCopyFile(file) ||
      !(await mutate(ownCopy, () => succeeded(unlink(join(path, name)))))
    ) {
      return false;
    }
  }
  // Check the folder identity right before the final rmdir, also when the
  // listing was empty.
  const last = await lstatOrNone(path);
  if (
    last === undefined ||
    !sameIdentity(last, folder) ||
    !isPrivateCopyFolder(last)
  ) {
    return false;
  }
  return mutate(ownCopy, () => succeeded(rmdir(path)));
}

async function requireCopyRoom(storeFolder: CheckedFolder): Promise<void> {
  const names = await readdir(storeFolder.path);
  const kept = names.filter((name) => isRecoveryFolderName(name)).length;
  // The kept-copy limit also bounds leftover recovery folders, which are
  // never removed automatically (L16); they stay for the manual route.
  if (kept >= SQLITE_STORE_IDENTIFY_COPIES_MAX) throw copyLimit();
}

function byPath(
  folder: CheckedCopyFolder,
  made: ReadonlyMap<string, CheckedSource>,
): Map<string, CheckedSource> {
  return new Map(
    [...made].map(([name, identity]) => [join(folder.path, name), identity]),
  );
}

async function copyImage(
  request: PrivateRecoveryRequest,
  folder: CheckedCopyFolder,
  folderId: BigIntStats,
  made: Map<string, CheckedSource>,
): Promise<void> {
  const { hooks, main, wal, file, verifyDarwinFileAcl: verifyAcl } = request;
  await request.gate();
  const copied = await mutate(request.gateNow, () =>
    hooks.copyMainFile({
      platform: request.platform,
      source: file,
      expect: {
        dev: main.dev,
        ino: main.ino,
        size: main.size,
        mtimeNs: main.mtimeNs,
        ctimeNs: main.ctimeNs,
      },
      targetFolder: folder.path,
      folderId: { dev: folderId.dev, ino: folderId.ino },
      maxBytes: main.size,
      remainingMs: hooks.remainingMs,
      ...(verifyAcl === undefined ? {} : { verifyDarwinFileAcl: verifyAcl }),
    }),
  );
  made.set(COPY_NAME, { dev: copied.dev, ino: copied.ino });
  await request.gate();
  const walPath = `${file}-wal`;
  // The -wal copy runs the same gate before its create and each write.
  const walCopy = await mutate(request.gateNow, () =>
    copyThroughHandle(
      {
        path: file,
        identity: { dev: main.dev, ino: main.ino },
        folderDatabaseNames: request.folderDatabaseNames,
        platform: request.platform,
        ...(verifyAcl === undefined
          ? {}
          : {
              verifyDarwinFileAcl: (
                _handle: FileHandle,
                held: BigIntStats,
              ): Promise<boolean> => verifyAcl(walPath, held),
            }),
      },
      '-wal',
      folder,
      Number(wal.size),
      wal,
      request.gateNow,
    ),
  );
  made.set(WAL_COPY_NAME, walCopy);
  await requireMadeCopies(byPath(folder, made));
  await requireMadeNames(folder.path, byPath(folder, made));
  await request.gate();
}

function requireQuickCheck(db: DatabaseSync): void {
  const rows = db.prepare('PRAGMA main.quick_check').all();
  if (rows.length !== 1 || rows[0]?.['quick_check'] !== 'ok') {
    throw resultDamaged();
  }
}

/** Private recovery (P6) and its close (P7). Returns the schema version. */
function recoverCopy(
  request: PrivateRecoveryRequest,
  folder: CheckedCopyFolder,
  made: ReadonlyMap<string, CheckedSource>,
  keepFolder: () => void,
): number {
  const copies = byPath(folder, made);
  const requireCopies = (): void => {
    requireMadeCopiesSync(copies);
    requireMadeNamesSync(folder.path, copies);
  };
  const url = pathToFileURL(join(folder.path, COPY_NAME));
  url.searchParams.set('mode', 'rw');
  let db: DatabaseSync | undefined;
  let schemaVersion = 0;
  let failure: SqliteStoreError | undefined;
  try {
    requireCopies();
    db = mutate(
      request.gateNow,
      () =>
        new DatabaseSync(url, {
          readOnly: false,
          enableForeignKeyConstraints: true,
        }),
    );
    const copy = db;
    let checkDamageOnFailure = false;
    let metadata: ExistingStoreMetadata;
    try {
      metadata = request.runOpenPrefix(copy, {
        beforeBegin: (): void => {
          requireCopies();
          // The gate again, in the turn of the private BEGIN EXCLUSIVE.
          request.gateNow();
          checkDamageOnFailure = true;
        },
        check: (): void => undefined,
        afterCommit: (): void => {
          request.gateNow();
          if (
            copy.prepare('PRAGMA main.journal_mode').get()?.['journal_mode'] !==
            'wal'
          ) {
            checkDamageOnFailure = false;
            throw copyRouteRefused();
          }
          request.gateNow();
        },
        beforeTransaction: request.gateNow,
      });
    } catch (error) {
      // Damage first: a metadata refusal comes only from an undamaged result.
      if (checkDamageOnFailure) {
        request.gateNow();
        requireQuickCheck(copy);
      }
      throw error;
    }
    request.gateNow();
    requireQuickCheck(copy);
    if (metadata.kind === 'newer_foundation') {
      throw refusal('foundation_version');
    }
    if (metadata.kind === 'newer_schema') {
      throw refusal('recovery_newer_schema');
    }
    schemaVersion = metadata.schemaVersion;
  } catch (error) {
    failure = recoveryResultError(error);
  }
  if (db?.isOpen === true) {
    try {
      db.close();
    } catch (error) {
      unclosedRecoveryConnections.add(db);
      keepFolder();
      throw failure ?? toSqliteStoreError(error, 'STORE_UNAVAILABLE');
    }
  }
  if (failure !== undefined) throw failure;
  return schemaVersion;
}

async function inRecoveryFolder(
  request: PrivateRecoveryRequest,
  storeFolder: CheckedFolder,
): Promise<number> {
  const path = await mutate(request.gateNow, () =>
    mkdtemp(join(storeFolder.path, SQLITE_STORE_RECOVERY_FOLDER_PREFIX)),
  );
  const made = new Map<string, CheckedSource>();
  let folderEntry: BigIntStats | undefined;
  let keep = false;
  let schemaVersion = 0;
  let failure: SqliteStoreError | undefined;
  try {
    const created = await lstat(path, { bigint: true });
    if (!isPrivateCopyFolder(created) || created.dev !== storeFolder.dev) {
      throw copyFolderChanged();
    }
    // Recorded only after its checks: a folder that fails them is not ours.
    folderEntry = created;
    if (
      !(await verifyCheckedChildDirectoryAcl(storeFolder, path, folderEntry))
    ) {
      throw refusal('directory_acl');
    }
    const folder = await openCheckedCopyFolder(
      request.root,
      request.chain,
      basename(path),
    );
    await copyImage(request, folder, folderEntry, made);
    schemaVersion = recoverCopy(request, folder, made, (): void => {
      keep = true;
    });
  } catch (error) {
    failure = toSqliteStoreError(error, 'STORE_UNAVAILABLE');
  }
  // The port settles only after its child exits, and the private connection
  // and every descriptor are closed here, so the discard comes last. A
  // failed private close or a failed discard leaves one folder (L11, L16)
  // and is a refusal; an earlier recovery error wins.
  if (
    !keep &&
    folderEntry !== undefined &&
    !(await removeOwnFolder(path, folderEntry, made))
  ) {
    failure ??= copyFolderChanged();
  }
  if (failure !== undefined) throw failure;
  return schemaVersion;
}

/**
 * Design steps 5 to 9: ceiling, gate, image grant, gate, copy limit,
 * disk reserve, copy folder, copy, private recovery, discard, then the grant
 * release. Every step boundary runs the one gate first; effects start only
 * after the gate that follows the grant wait. Returns the schema version of
 * the supported result.
 */
export async function recoverPrivateImage(
  request: PrivateRecoveryRequest,
): Promise<number> {
  const { main, wal } = request;
  if (main.size + wal.size > SQLITE_STORE_RECOVERY_MAX_BYTES) {
    throw copySizeLimit();
  }
  request.gateNow();
  const storeFolder = request.chain[request.chain.length - 1];
  if (storeFolder === undefined) throw copyFolderChanged();
  const release = await request.hooks.takeImageGrant();
  try {
    await request.gate();
    await requireCopyRoom(storeFolder);
    request.gateNow();
    // Peak: the private main can grow by the WAL pages while the copied WAL
    // stays; the fixed reserve comes on top.
    await requireDiskReserve(storeFolder.path, main.size + 2n * wal.size);
    return await inRecoveryFolder(request, storeFolder);
  } finally {
    release();
  }
}
