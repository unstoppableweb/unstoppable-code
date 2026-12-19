import { createHash } from 'node:crypto';
import { type BigIntStats, lstatSync, readdirSync } from 'node:fs';
import {
  type FileHandle,
  lstat,
  open as openFile,
  readdir,
  statfs,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { ownSqlitePrimaryCode, SqliteStoreError } from './errors';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { foldedPathIdentity } from './path-identity';
import {
  type CheckedSource,
  type CheckedState,
  openRegularForRead,
} from './private-image-format';
import {
  CheckedFolder,
  CheckedRoot,
  folderNotTrusted,
  hasTrustedFileFacts,
  requireCompleteCheckedChain,
  SQLITE_STORE_FOLDER_MODE,
  verifyCheckedChildDirectoryAcl,
} from './store-root';

/** Filename of the verified copy metadata record inside a private copy folder. */
export const SQLITE_STORE_COPY_RECORD = 'source.json';

/**
 * Fixed internal basename for the copied main database inside a private copy
 * folder, avoiding collision when the source database is named `source.json`.
 */
export const SQLITE_STORE_PRIVATE_DB_NAME = 'database.sqlite';

/** Prefix for private copy folders inside a store's directory. */
export const SQLITE_STORE_COPY_FOLDER_PREFIX = '.canopy-identify-';

/** Prefix of a recovery copy folder (`mkdtemp` adds six characters). */
export const SQLITE_STORE_RECOVERY_FOLDER_PREFIX = '.canopy-recover-';

/** Maximum number of kept private copy folders per database directory. */
export const SQLITE_STORE_IDENTIFY_COPIES_MAX = 3;

/** Required free disk reserve (1 GiB) above a private copy's peak size. */
export const SQLITE_STORE_COPY_DISK_RESERVE_BYTES = 1024n * 1024n * 1024n;

/**
 * Copyable SQLite side-file suffixes tracked alongside a database main file.
 * Excludes `-shm` because SQLite rebuilds shared memory from `-wal` and
 * opening/closing a descriptor on a live `-shm` file releases POSIX WAL record
 * locks held by another thread in this process.
 */
export const SIDE_FILE_SUFFIXES = ['-wal', '-journal'] as const;

/** Copyable side-file suffix derived from a checked owning main database path. */
export type SideFileSuffix = (typeof SIDE_FILE_SUFFIXES)[number];

/** Verifies that an opened regular-file descriptor on macOS has no extended ACL. */
export type VerifyDarwinFileDescriptorAcl = (
  handle: FileHandle,
  observed: BigIntStats,
) => Promise<boolean>;

/**
 * Checked owning main database path, identity, and complete set of store
 * database basenames in that store folder. Side-file helpers derive
 * `${path}-wal` and `${path}-journal` internally, refuse any candidate whose
 * basename collides with any store database name in that folder (exact or
 * case-folded) or whose inode matches `identity` or any registered sibling
 * database, and verify the opened descriptor against macOS regular-file ACL
 * policy so a live main database inode is never opened or closed by the
 * side-file copier.
 */
export interface CheckedMainDatabase {
  readonly path: string;
  readonly identity: CheckedSource;
  readonly folderDatabaseNames: ReadonlySet<string>;
  readonly platform: PlatformOperatingSystem;
  readonly siblingIdentities?: readonly CheckedSource[];
  readonly verifyDarwinFileAcl?: VerifyDarwinFileDescriptorAcl;
}

/** Allowed destination filenames inside a verified private copy folder. */
export type CopyOutputFileName =
  | typeof SQLITE_STORE_PRIVATE_DB_NAME
  | `${typeof SQLITE_STORE_PRIVATE_DB_NAME}${SideFileSuffix}`
  | typeof SQLITE_STORE_COPY_RECORD;

const COPY_OUTPUT_FILE_NAMES: ReadonlySet<string> = new Set([
  SQLITE_STORE_PRIVATE_DB_NAME,
  `${SQLITE_STORE_PRIVATE_DB_NAME}-wal`,
  `${SQLITE_STORE_PRIVATE_DB_NAME}-journal`,
  SQLITE_STORE_COPY_RECORD,
]);

/** All SQLite side-file suffixes checked via `lstat` without opening a handle. */
const SQLITE_ARTIFACT_SUFFIXES = ['-wal', '-journal', '-shm'] as const;

const COPY_RECORD_FORMAT = 2;
const COPY_RECORD_MAX_BYTES = 4096;
const COPY_CHUNK_BYTES = 1024 * 1024;
const SQLITE_FULL_CODE = 13;

const checkedCopyFolderMint = Symbol('checked-copy-folder');

/**
 * Unforgeable binding to a verified private copy folder under a checked store
 * chain. Destination paths are derived internally from this binding so writes,
 * verifications, and cleanup cannot target an unrelated directory.
 */
export class CheckedCopyFolder {
  readonly #root: CheckedRoot;
  readonly #chain: readonly CheckedFolder[];
  readonly #storeFolder: CheckedFolder;
  readonly #identity: CheckedSource;
  public readonly name: string;
  public readonly path: string;

  public constructor(
    mint: symbol,
    root: CheckedRoot,
    chain: readonly CheckedFolder[],
    storeFolder: CheckedFolder,
    name: string,
    path: string,
    identity: CheckedSource,
  ) {
    if (mint !== checkedCopyFolderMint) {
      throw folderNotTrusted();
    }
    this.#root = root;
    this.#chain = chain;
    this.#storeFolder = storeFolder;
    this.name = name;
    this.path = path;
    this.#identity = identity;
  }

  public static isMinted(value: unknown): value is CheckedCopyFolder {
    return value instanceof CheckedCopyFolder && #identity in value;
  }

  public async requireChain(): Promise<void> {
    try {
      await requireCompleteCheckedChain(this.#root, this.#chain);
    } catch {
      throw copyFolderChanged();
    }
  }

  public async requireSameFolder(): Promise<void> {
    const entry = await lstat(this.path, { bigint: true }).catch(
      (): undefined => undefined,
    );
    if (
      entry === undefined ||
      entry.dev !== this.#identity.dev ||
      entry.ino !== this.#identity.ino ||
      !isPrivateCopyFolder(entry) ||
      !(await verifyCheckedChildDirectoryAcl(
        this.#storeFolder,
        this.path,
        entry,
      ))
    ) {
      throw copyFolderChanged();
    }
  }
}

/**
 * Verifies an existing private copy folder directly beneath the checked store
 * directory (checking chain, owner-only `0700` mode, and Darwin directory ACL)
 * and returns a minted `CheckedCopyFolder` binding.
 */
export async function openCheckedCopyFolder(
  root: CheckedRoot,
  chain: readonly CheckedFolder[],
  folderName: string,
): Promise<CheckedCopyFolder> {
  const storeFolder = chain[chain.length - 1];
  if (
    !CheckedRoot.isMinted(root) ||
    !CheckedRoot.matchesRequestedFolder(root, chain) ||
    storeFolder === undefined ||
    !CheckedFolder.isMinted(storeFolder) ||
    (!isCopyFolderName(folderName) && !isRecoveryFolderName(folderName))
  ) {
    throw copyFolderChanged();
  }
  try {
    await requireCompleteCheckedChain(root, chain);
  } catch {
    throw copyFolderChanged();
  }
  const folderPath = join(storeFolder.path, folderName);
  if (
    dirname(folderPath) !== storeFolder.path ||
    basename(folderPath) !== folderName
  ) {
    throw copyFolderChanged();
  }
  const entry = await lstat(folderPath, { bigint: true }).catch(
    (): undefined => undefined,
  );
  if (
    entry === undefined ||
    !isPrivateCopyFolder(entry) ||
    !(await verifyCheckedChildDirectoryAcl(storeFolder, folderPath, entry))
  ) {
    throw copyFolderChanged();
  }
  return new CheckedCopyFolder(
    checkedCopyFolderMint,
    root,
    [...chain],
    storeFolder,
    folderName,
    folderPath,
    { dev: entry.dev, ino: entry.ino },
  );
}

function resolveCopyTarget(
  copyFolder: CheckedCopyFolder,
  fileName: CopyOutputFileName,
): string {
  if (
    !CheckedCopyFolder.isMinted(copyFolder) ||
    !COPY_OUTPUT_FILE_NAMES.has(fileName)
  ) {
    throw copyFolderChanged();
  }
  const target = join(copyFolder.path, fileName);
  if (dirname(target) !== copyFolder.path || basename(target) !== fileName) {
    throw copyFolderChanged();
  }
  return target;
}

/** Identity facts recorded after SQLite inspects a private copy. */
export interface CopyIdentity {
  readonly storeId: string | undefined;
  readonly hasMeta: boolean;
  readonly tables: number;
}

/** Verified metadata record for a kept private copy folder. */
export interface CopyRecord {
  readonly databaseName: string;
  readonly source: string;
  readonly identity: CopyIdentity;
  readonly mainCopy: CheckedSource;
}

/** One kept private copy folder discovered in a store directory. */
export interface KeptCopy {
  readonly folder: string;
  readonly bytes: bigint;
  readonly record: CopyRecord | undefined;
}

interface CopyEntryStats {
  readonly isSymbolicLink: () => boolean;
  readonly isFile: () => boolean;
  readonly nlink: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly uid: bigint;
  readonly mode: bigint;
}

interface VolumeSpace {
  readonly bavail: bigint;
  readonly bsize: bigint;
}

function fsErrorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function processUid(): bigint | undefined {
  return typeof process.getuid === 'function'
    ? BigInt(process.getuid())
    : undefined;
}

function isPlainObject(value: unknown): value is object {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function ownProperty(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined &&
    Object.prototype.hasOwnProperty.call(descriptor, 'value')
    ? descriptor.value
    : undefined;
}

function ownTextField(value: object, key: string): string | undefined {
  const item = ownProperty(value, key);
  return typeof item === 'string' ? item : undefined;
}

function invalidSideFilePath(): SqliteStoreError {
  return new SqliteStoreError('INVALID_REQUEST', undefined, { step: 'path' });
}

function fileAclNotVerified(): SqliteStoreError {
  return new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
    step: 'file_acl',
  });
}

function sameFileIdentity(left: CheckedSource, right: CheckedSource): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function collidesWithFolderDatabaseName(
  candidateName: string,
  folderDatabaseNames: ReadonlySet<string>,
): boolean {
  if (folderDatabaseNames.has(candidateName)) return true;
  const candidateFolded = foldedPathIdentity(candidateName);
  for (const name of folderDatabaseNames) {
    if (foldedPathIdentity(name) === candidateFolded) return true;
  }
  return false;
}

function deriveSideFilePath(
  main: CheckedMainDatabase,
  suffix: SideFileSuffix,
): string {
  const mainName = basename(main.path);
  if (
    !SIDE_FILE_SUFFIXES.includes(suffix) ||
    !isStoreDatabaseName(mainName) ||
    !main.folderDatabaseNames.has(mainName)
  ) {
    throw invalidSideFilePath();
  }
  for (const name of main.folderDatabaseNames) {
    if (!isStoreDatabaseName(name)) throw invalidSideFilePath();
  }
  const derived = `${main.path}${suffix}`;
  const derivedName = basename(derived);
  if (
    derived === main.path ||
    !isStoreDatabaseName(derivedName) ||
    collidesWithFolderDatabaseName(derivedName, main.folderDatabaseNames)
  ) {
    throw invalidSideFilePath();
  }
  return derived;
}

/**
 * Validates a recorded database basename using the same rule as
 * `openSqliteStore`: non-empty, not `.` or `..`, a single path segment with no
 * platform path separator, no NUL byte, and lossless UTF-8 encoding. Accepts
 * literal backslashes on POSIX platforms.
 */
function isStoreDatabaseName(name: string): boolean {
  return (
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    basename(name) === name &&
    !name.includes(sep) &&
    !name.includes('\0') &&
    Buffer.from(name, 'utf8').toString('utf8') === name
  );
}

async function lstatOrAbsent(
  path: string,
  onError: () => SqliteStoreError,
): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (fsErrorCode(error) === 'ENOENT') return undefined;
    throw onError();
  }
}

/** Refusal when free disk space is below peak copy bytes plus the 1 GiB reserve. */
export function copyDiskReserve(): SqliteStoreError {
  return new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
    step: 'copy_disk_reserve',
  });
}

/** Refusal when the private copy folder or its entries changed unexpectedly. */
export function copyFolderChanged(): SqliteStoreError {
  return new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
    step: 'copy_folder_changed',
  });
}

/** Refusal when a copy source changed identity, size, or mtime during inspection. */
export function copySourceChanged(): SqliteStoreError {
  return new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
    step: 'copy_source_changed',
  });
}

/** Refusal when a copy size or page-count product exceeds its checked bound. */
export function copySizeLimit(): SqliteStoreError {
  return new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
    step: 'copy_size_limit',
  });
}

/** Refusal when a store folder already holds the maximum kept private copies. */
export function copyLimit(): SqliteStoreError {
  return new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
    step: 'copy_limit',
  });
}

/** Maps ENOSPC, EDQUOT, or SQLITE_FULL on the copy route to `copy_disk_reserve`. */
export function diskFullAsReserve(error: unknown): unknown {
  const code = fsErrorCode(error);
  return code === 'ENOSPC' ||
    code === 'EDQUOT' ||
    ownSqlitePrimaryCode(error) === SQLITE_FULL_CODE
    ? copyDiskReserve()
    : error;
}

type CopyFolderPrefix =
  | typeof SQLITE_STORE_COPY_FOLDER_PREFIX
  | typeof SQLITE_STORE_RECOVERY_FOLDER_PREFIX;

export function copyPrefix(
  databaseName: string,
  prefix: CopyFolderPrefix = SQLITE_STORE_COPY_FOLDER_PREFIX,
): string {
  if (prefix === SQLITE_STORE_RECOVERY_FOLDER_PREFIX) return prefix;
  const tag = createHash('sha256')
    .update(databaseName)
    .digest('hex')
    .slice(0, 12);
  return `${prefix}${tag}-`;
}

/** Whether `name` has the exact shape of a kept private copy folder. */
export function isCopyFolderName(name: string): boolean {
  if (!name.startsWith(SQLITE_STORE_COPY_FOLDER_PREFIX)) return false;
  const rest = name.slice(SQLITE_STORE_COPY_FOLDER_PREFIX.length);
  return (
    rest.length === 19 &&
    /^[0-9a-f]{12}-/.test(rest) &&
    !rest.includes('/') &&
    !rest.includes('\\') &&
    !rest.includes('\0')
  );
}

/** Whether `name` has the exact shape of a `mkdtemp` recovery folder. */
export function isRecoveryFolderName(name: string): boolean {
  return (
    name.startsWith(SQLITE_STORE_RECOVERY_FOLDER_PREFIX) &&
    /^[0-9A-Za-z]{6}$/.test(
      name.slice(SQLITE_STORE_RECOVERY_FOLDER_PREFIX.length),
    )
  );
}

/**
 * The fixed internal main database filename and its tracked side-file names
 * inside a private copy folder (independent of the original database basename).
 */
export function copyNames(): string[] {
  return [
    SQLITE_STORE_PRIVATE_DB_NAME,
    ...SIDE_FILE_SUFFIXES.map(
      (suffix) => `${SQLITE_STORE_PRIVATE_DB_NAME}${suffix}`,
    ),
  ];
}

/** Formats a regular file's checked identity as `dev:ino:size:mtimeNs`. */
export function identityText(
  entry: CheckedState | undefined,
): string | undefined {
  return entry === undefined
    ? undefined
    : `${String(entry.dev)}:${String(entry.ino)}:${String(entry.size)}:${String(entry.mtimeNs)}`;
}

/**
 * Computes a copy file's live state string (`dev:ino:size:mtimeNs`), `'absent'`
 * on ENOENT, or `'unsafe'` on links, multi-link files, non-regular entries,
 * untrusted mode/owner, or stat failures.
 */
export async function copyFileState(path: string): Promise<string> {
  try {
    const entry = await lstat(path, { bigint: true });
    if (
      entry.isSymbolicLink() ||
      !entry.isFile() ||
      entry.nlink !== 1n ||
      !hasTrustedFileFacts(entry.uid, entry.mode)
    ) {
      return 'unsafe';
    }
    return `${String(entry.dev)}:${String(entry.ino)}:${String(entry.size)}:${String(entry.mtimeNs)}`;
  } catch (error) {
    return fsErrorCode(error) === 'ENOENT' ? 'absent' : 'unsafe';
  }
}

/** Extracts `dev` and `ino` from a valid `copyFileState` string, or `undefined`. */
export function recordedIdentity(
  state: string | undefined,
): CheckedSource | undefined {
  const match = /^(\d+):(\d+):\d+:\d+$/.exec(state ?? '');
  if (match === null) return undefined;
  const [, dev, ino] = match;
  if (dev === undefined || ino === undefined) return undefined;
  return { dev: BigInt(dev), ino: BigInt(ino) };
}

/** Encodes the checked source identity of a main database and its side files. */
export function sourceIdentity(
  main: CheckedState,
  ledger: ReadonlyMap<string, CheckedState | undefined>,
  sides: readonly string[],
): string {
  const parts: string[] = [];
  for (const suffix of ['', ...sides]) {
    const entry = suffix === '' ? main : ledger.get(suffix);
    parts.push(`${suffix}=${identityText(entry) ?? '-'}`);
  }
  return parts.join('|');
}

/** Whether `entry` is an owner-only mode `0700` non-symlink directory. */
export function isPrivateCopyFolder(entry: BigIntStats): boolean {
  const uid = processUid();
  return (
    uid !== undefined &&
    !entry.isSymbolicLink() &&
    entry.isDirectory() &&
    entry.uid === uid &&
    (entry.mode & 0o7777n) === BigInt(SQLITE_STORE_FOLDER_MODE)
  );
}

interface ReadRecordFile {
  readonly text: string;
  readonly fileState: string;
}

interface VerifiedCopyRecordWithStates {
  readonly record: CopyRecord;
  readonly mainCopyState: string;
  readonly recordFileState: string;
}

async function boundedRecordText(
  file: string,
  checked: CheckedState,
): Promise<ReadRecordFile | undefined> {
  let handle: FileHandle;
  try {
    handle = await openRegularForRead(file, checked, copyFolderChanged);
  } catch {
    return undefined;
  }
  try {
    const buffer = Buffer.alloc(COPY_RECORD_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        length,
        buffer.length - length,
        length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > COPY_RECORD_MAX_BYTES) return undefined;
    const held = await handle.stat({ bigint: true });
    if (
      !held.isFile() ||
      held.nlink !== 1n ||
      !hasTrustedFileFacts(held.uid, held.mode) ||
      held.dev !== checked.dev ||
      held.ino !== checked.ino ||
      held.size !== BigInt(length) ||
      held.size !== checked.size ||
      held.mtimeNs !== checked.mtimeNs
    ) {
      return undefined;
    }
    return {
      text: buffer.subarray(0, length).toString('utf8'),
      fileState: `${String(held.dev)}:${String(held.ino)}:${String(held.size)}:${String(held.mtimeNs)}`,
    };
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

async function verifiedCopyRecordWithStates(
  folder: string,
  databaseName: string,
): Promise<VerifiedCopyRecordWithStates | undefined> {
  if (!isStoreDatabaseName(databaseName)) return undefined;
  const file = join(folder, SQLITE_STORE_COPY_RECORD);
  const entry = await lstat(file, { bigint: true }).catch(
    (): undefined => undefined,
  );
  if (
    entry === undefined ||
    entry.isSymbolicLink() ||
    !entry.isFile() ||
    entry.nlink !== 1n ||
    !hasTrustedFileFacts(entry.uid, entry.mode) ||
    entry.size > BigInt(COPY_RECORD_MAX_BYTES)
  ) {
    return undefined;
  }
  const readResult = await boundedRecordText(file, entry);
  if (readResult === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readResult.text);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  if (ownProperty(parsed, 'format') !== COPY_RECORD_FORMAT) return undefined;
  const recordedDatabaseName = ownTextField(parsed, 'databaseName');
  const source = ownTextField(parsed, 'source');
  const copies = ownProperty(parsed, 'copies');
  const identity = ownProperty(parsed, 'identity');
  if (
    recordedDatabaseName !== databaseName ||
    source === undefined ||
    !isPlainObject(copies) ||
    !isPlainObject(identity)
  ) {
    return undefined;
  }
  const mainRecorded = ownTextField(copies, SQLITE_STORE_PRIVATE_DB_NAME);
  const mainCopy = recordedIdentity(mainRecorded);
  if (mainRecorded === undefined || mainCopy === undefined) return undefined;
  for (const name of copyNames()) {
    const hasField = Object.prototype.hasOwnProperty.call(copies, name);
    const recorded = hasField ? ownProperty(copies, name) : 'absent';
    if (typeof recorded !== 'string') return undefined;
    const now = await copyFileState(join(folder, name));
    if (now === 'unsafe' || recorded !== now) return undefined;
  }
  const hasMeta = ownProperty(identity, 'hasMeta');
  const tables = ownProperty(identity, 'tables');
  const rawStoreId = ownProperty(identity, 'storeId');
  if (
    typeof hasMeta !== 'boolean' ||
    typeof tables !== 'number' ||
    !Number.isSafeInteger(tables) ||
    tables < 0 ||
    (rawStoreId !== undefined && typeof rawStoreId !== 'string')
  ) {
    return undefined;
  }
  return {
    record: {
      databaseName: recordedDatabaseName,
      source,
      identity: { storeId: rawStoreId, hasMeta, tables },
      mainCopy,
    },
    mainCopyState: mainRecorded,
    recordFileState: readResult.fileState,
  };
}

/**
 * Reads and verifies a kept copy folder's `source.json` record through one
 * checked handle bounded to 4 KiB, confirming format 2, matching original
 * `databaseName`, own-property schema, and live identity match for the fixed
 * internal database copy and every tracked side-file slot.
 */
export async function verifiedCopyRecord(
  folder: string,
  databaseName: string,
): Promise<CopyRecord | undefined> {
  return (await verifiedCopyRecordWithStates(folder, databaseName))?.record;
}

/**
 * Checks that a kept copy folder contains exactly the fixed internal database
 * copy (`database.sqlite`) and `source.json` (no extra entries), each a
 * trusted single-link regular file.
 */
export async function keptFolderReadable(folder: string): Promise<boolean> {
  const names = await readdir(folder).catch((): undefined => undefined);
  if (
    names === undefined ||
    !names.includes(SQLITE_STORE_PRIVATE_DB_NAME) ||
    !names.includes(SQLITE_STORE_COPY_RECORD) ||
    names.some(
      (name) =>
        name !== SQLITE_STORE_PRIVATE_DB_NAME &&
        name !== SQLITE_STORE_COPY_RECORD,
    )
  ) {
    return false;
  }
  for (const name of names) {
    const file = await lstat(join(folder, name), { bigint: true }).catch(
      (): undefined => undefined,
    );
    if (
      file === undefined ||
      file.isSymbolicLink() ||
      !file.isFile() ||
      file.nlink !== 1n ||
      !hasTrustedFileFacts(file.uid, file.mode)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Lists kept private copy folders in a checked store folder. Every prefixed
 * directory counts toward the cap and stats, while records are read only for
 * `databaseName`'s own private folders after verifying the checked folder chain
 * and the chain's bound Darwin directory ACL policy, and revalidated against
 * the checked chain and child directory identity before returning any record.
 */
export async function listKeptCopies(
  root: CheckedRoot,
  chain: readonly CheckedFolder[],
  databaseName: string,
  route: 'identify' | 'stats',
  folderPrefix: CopyFolderPrefix = SQLITE_STORE_COPY_FOLDER_PREFIX,
): Promise<KeptCopy[]> {
  const storeFolder = chain[chain.length - 1];
  if (
    !CheckedRoot.isMinted(root) ||
    !CheckedRoot.matchesRequestedFolder(root, chain) ||
    storeFolder === undefined ||
    !CheckedFolder.isMinted(storeFolder)
  ) {
    if (route === 'identify') throw folderNotTrusted();
    return [];
  }
  try {
    await requireCompleteCheckedChain(root, chain);
  } catch {
    if (route === 'identify') throw folderNotTrusted();
    return [];
  }
  const realFolder = storeFolder.path;
  const prefix = copyPrefix(databaseName, folderPrefix);
  const recovery = prefix === SQLITE_STORE_RECOVERY_FOLDER_PREFIX;
  const names = await readdir(realFolder).catch((error: unknown): string[] => {
    if (fsErrorCode(error) === 'ENOENT') return [];
    throw folderNotTrusted();
  });
  const kept: KeptCopy[] = [];
  for (const name of names) {
    if (recovery ? !isRecoveryFolderName(name) : !isCopyFolderName(name))
      continue;
    const own = name.startsWith(prefix);
    const folder = join(realFolder, name);
    const entry = await lstatOrAbsent(folder, folderNotTrusted);
    if (entry === undefined || entry.isSymbolicLink() || !entry.isDirectory()) {
      continue;
    }
    if (recovery) {
      kept.push({ folder, bytes: 0n, record: undefined });
      continue;
    }
    let bytes = 0n;
    for (const file of [
      SQLITE_STORE_PRIVATE_DB_NAME,
      ...SQLITE_ARTIFACT_SUFFIXES.map(
        (suffix) => `${SQLITE_STORE_PRIVATE_DB_NAME}${suffix}`,
      ),
    ]) {
      const fileEntry = await lstat(join(folder, file), { bigint: true }).catch(
        (): undefined => undefined,
      );
      if (
        fileEntry !== undefined &&
        !fileEntry.isSymbolicLink() &&
        fileEntry.isFile()
      ) {
        bytes += fileEntry.size;
      }
    }
    const readable =
      own &&
      isPrivateCopyFolder(entry) &&
      (await verifyCheckedChildDirectoryAcl(storeFolder, folder, entry)) &&
      (await keptFolderReadable(folder));
    const verified = readable
      ? await verifiedCopyRecordWithStates(folder, databaseName)
      : undefined;
    let record = verified?.record;
    if (verified !== undefined) {
      let chainStillValid = true;
      try {
        await requireCompleteCheckedChain(root, chain);
      } catch {
        chainStillValid = false;
      }
      if (!chainStillValid) {
        if (route === 'identify') throw folderNotTrusted();
        return [];
      }
      const afterDir = await lstat(folder, { bigint: true }).catch(
        (): undefined => undefined,
      );
      const mainLiveState = await copyFileState(
        join(folder, SQLITE_STORE_PRIVATE_DB_NAME),
      );
      const recordLiveState = await copyFileState(
        join(folder, SQLITE_STORE_COPY_RECORD),
      );
      if (
        afterDir === undefined ||
        afterDir.dev !== entry.dev ||
        afterDir.ino !== entry.ino ||
        !isPrivateCopyFolder(afterDir) ||
        !(await verifyCheckedChildDirectoryAcl(
          storeFolder,
          folder,
          afterDir,
        )) ||
        !(await keptFolderReadable(folder)) ||
        mainLiveState !== verified.mainCopyState ||
        recordLiveState !== verified.recordFileState
      ) {
        record = undefined;
      }
    }
    kept.push({ folder, bytes, record });
  }
  try {
    await requireCompleteCheckedChain(root, chain);
  } catch {
    if (route === 'identify') throw folderNotTrusted();
    return [];
  }
  return kept;
}

/**
 * Verifies that the filesystem holding `folder` has at least `peak` plus 1 GiB
 * of available space (`bavail * bsize`), throwing `copy_disk_reserve` otherwise.
 */
export async function requireDiskReserve(
  folder: string,
  peak: bigint,
  readStatfs: (path: string) => Promise<VolumeSpace> = (path) =>
    statfs(path, { bigint: true }),
): Promise<void> {
  if (peak < 0n) throw copyDiskReserve();
  const space = await readStatfs(folder);
  if (
    space.bavail * space.bsize <
    peak + SQLITE_STORE_COPY_DISK_RESERVE_BYTES
  ) {
    throw copyDiskReserve();
  }
}

/**
 * Exclusively creates one `0600` file inside a checked private copy folder,
 * verifying the folder chain and folder identity before create, the opened
 * handle against `lstat(target)`, and the copy folder again before returning.
 * If post-create verification fails after the first descriptor stat, the handle
 * is closed and checked cleanup removes the created output.
 */
export async function createInCopyFolder(
  copyFolder: CheckedCopyFolder,
  fileName: CopyOutputFileName,
  onCreated?: (made: CheckedSource) => void,
  gate?: () => void,
): Promise<FileHandle> {
  const target = resolveCopyTarget(copyFolder, fileName);
  await copyFolder.requireChain();
  await copyFolder.requireSameFolder();
  gate?.();
  const output = await openFile(target, 'wx', 0o600).catch(
    (error: unknown): never => {
      throw diskFullAsReserve(error);
    },
  );
  let made: CheckedSource | undefined;
  try {
    const held = await output.stat({ bigint: true });
    made = { dev: held.dev, ino: held.ino };
    const named = await lstat(target, { bigint: true }).catch(
      (): undefined => undefined,
    );
    if (
      named === undefined ||
      named.isSymbolicLink() ||
      !named.isFile() ||
      named.nlink !== 1n ||
      named.dev !== held.dev ||
      named.ino !== held.ino ||
      (held.mode & 0o7777n) !== 0o600n ||
      (named.mode & 0o7777n) !== 0o600n ||
      !hasTrustedFileFacts(named.uid, named.mode)
    ) {
      throw copyFolderChanged();
    }
    await copyFolder.requireSameFolder();
    onCreated?.(made);
    return output;
  } catch (error) {
    try {
      await output.close();
    } catch {
      // Preserve the original failure and still attempt checked cleanup.
    }
    if (made !== undefined) {
      await cleanupCreatedCopyOutput(copyFolder, target, made);
    }
    throw error;
  }
}

function collidesWithRecordedSiblingIdentity(
  candidate: CheckedSource,
  main: CheckedMainDatabase,
): boolean {
  if (sameFileIdentity(candidate, main.identity)) return true;
  if (main.siblingIdentities === undefined) return false;
  for (const sibling of main.siblingIdentities) {
    if (sameFileIdentity(candidate, sibling)) return true;
  }
  return false;
}

async function assertNoSiblingInodeCollision(
  candidate: CheckedSource,
  main: CheckedMainDatabase,
): Promise<void> {
  if (collidesWithRecordedSiblingIdentity(candidate, main)) {
    throw invalidSideFilePath();
  }
  const storeDir = dirname(main.path);
  const mainName = basename(main.path);
  for (const siblingName of main.folderDatabaseNames) {
    if (siblingName === mainName) continue;
    const siblingPath = join(storeDir, siblingName);
    let siblingStat: BigIntStats | undefined;
    try {
      siblingStat = await lstat(siblingPath, { bigint: true });
    } catch (error) {
      const code = fsErrorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      throw invalidSideFilePath();
    }
    if (sameFileIdentity(candidate, siblingStat)) {
      throw invalidSideFilePath();
    }
  }
}

/**
 * Derives a copyable side-file path (`${main.path}-wal` or
 * `${main.path}-journal`) from the checked owning main database, refuses any
 * path or live inode colliding with `main.identity` or any registered sibling
 * database in the folder before opening, then opens with
 * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` and verifies `isFile`, `nlink === 1n`,
 * trusted facts, `dev`, `ino`, `size`, and `mtimeNs` on the opened handle.
 */
export async function openCheckedSource(
  main: CheckedMainDatabase,
  suffix: SideFileSuffix,
  checked: CheckedState,
): Promise<FileHandle> {
  const verifyFileAcl =
    main.platform === 'darwin' ? main.verifyDarwinFileAcl : undefined;
  if (main.platform === 'darwin' && verifyFileAcl === undefined) {
    throw fileAclNotVerified();
  }
  const source = deriveSideFilePath(main, suffix);
  if (collidesWithRecordedSiblingIdentity(checked, main)) {
    throw invalidSideFilePath();
  }
  const preOpen = await lstat(source, { bigint: true }).catch(
    (): undefined => undefined,
  );
  if (
    preOpen === undefined ||
    preOpen.isSymbolicLink() ||
    !preOpen.isFile() ||
    preOpen.nlink !== 1n
  ) {
    throw copySourceChanged();
  }
  await assertNoSiblingInodeCollision(preOpen, main);
  if (!sameFileIdentity(preOpen, checked)) {
    throw copySourceChanged();
  }
  const input = await openRegularForRead(source, checked, copySourceChanged);
  try {
    const held = await input.stat({ bigint: true });
    if (held.size !== checked.size || held.mtimeNs !== checked.mtimeNs) {
      throw copySourceChanged();
    }
    if (verifyFileAcl !== undefined) {
      let aclTrusted = false;
      try {
        aclTrusted = (await verifyFileAcl(input, held)) === true;
      } catch {
        throw fileAclNotVerified();
      }
      if (!aclTrusted) throw fileAclNotVerified();
    }
    return input;
  } catch (error) {
    await input.close();
    throw error;
  }
}

/**
 * Best-effort cleanup of a newly created copy output when copying fails:
 * unlinks `target` only after rechecking the copy folder chain, copy folder
 * identity, and that `target` still matches the created `(dev, ino)` as a
 * trusted single-link regular file.
 *
 * Known runtime limit: `node:fs/promises` exposes `unlink(path)` without a
 * directory-descriptor or inode-conditioned unlink primitive, so cleanup relies
 * on owner-only `0700` folder isolation plus pre-unlink identity rechecks.
 */
async function cleanupCreatedCopyOutput(
  copyFolder: CheckedCopyFolder,
  target: string,
  made: CheckedSource,
): Promise<void> {
  try {
    await copyFolder.requireChain();
    await copyFolder.requireSameFolder();
    const entry = await lstat(target, { bigint: true }).catch(
      (): undefined => undefined,
    );
    if (isMadeCopy(entry, made)) {
      await unlink(target);
    }
  } catch {
    // Preserve the original copy failure; never unlink without verified match.
  }
}

/**
 * Copies a checked side file (`-wal` or `-journal` derived from the checked
 * owning main database) into the bound private copy folder strictly through
 * handles, bounded to `maxBytes` (refusing both growth and shrinkage) and
 * cleaning up the created destination on failure after rechecking identity.
 * `gate` runs right before the create and before each write, in the same turn
 * as the effect, and stops the copy when it throws.
 */
export async function copyThroughHandle(
  main: CheckedMainDatabase,
  suffix: SideFileSuffix,
  copyFolder: CheckedCopyFolder,
  maxBytes: number,
  checked: CheckedState,
  gate?: () => void,
): Promise<CheckedSource> {
  const source = deriveSideFilePath(main, suffix);
  const fileName: CopyOutputFileName = `${SQLITE_STORE_PRIVATE_DB_NAME}${suffix}`;
  const target = resolveCopyTarget(copyFolder, fileName);
  if (
    target === main.path ||
    target === source ||
    collidesWithRecordedSiblingIdentity(checked, main)
  ) {
    throw invalidSideFilePath();
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw copySizeLimit();
  }
  let made: CheckedSource | undefined;
  const output = await createInCopyFolder(
    copyFolder,
    fileName,
    (created): void => {
      made = created;
    },
    gate,
  );
  let succeeded = false;
  try {
    try {
      if (made === undefined) throw copyFolderChanged();
      const input = await openCheckedSource(main, suffix, checked);
      try {
        const buffer = Buffer.alloc(COPY_CHUNK_BYTES);
        let position = 0;
        for (;;) {
          const want = Math.min(COPY_CHUNK_BYTES, maxBytes + 1 - position);
          const { bytesRead } = await input.read(buffer, 0, want, position);
          if (bytesRead === 0) break;
          if (position + bytesRead > maxBytes) throw copySourceChanged();
          let written = 0;
          while (written < bytesRead) {
            gate?.();
            const { bytesWritten } = await output
              .write(buffer, written, bytesRead - written, position + written)
              .catch((error: unknown): never => {
                throw diskFullAsReserve(error);
              });
            if (bytesWritten === 0) throw copyFolderChanged();
            written += bytesWritten;
          }
          position += bytesRead;
        }
        if (position !== maxBytes) throw copySourceChanged();
        const afterRead = await input.stat({ bigint: true });
        if (
          !afterRead.isFile() ||
          afterRead.nlink !== 1n ||
          afterRead.dev !== checked.dev ||
          afterRead.ino !== checked.ino ||
          afterRead.size !== checked.size ||
          afterRead.mtimeNs !== checked.mtimeNs ||
          !hasTrustedFileFacts(afterRead.uid, afterRead.mode)
        ) {
          throw copySourceChanged();
        }
      } finally {
        await input.close();
      }
    } finally {
      await output.close();
    }
    succeeded = true;
    return made;
  } finally {
    if (!succeeded && made !== undefined) {
      await cleanupCreatedCopyOutput(copyFolder, target, made);
    }
  }
}

function isMadeCopy(
  entry: CopyEntryStats | undefined,
  identity: CheckedSource,
): boolean {
  return (
    entry !== undefined &&
    !entry.isSymbolicLink() &&
    entry.isFile() &&
    entry.nlink === 1n &&
    entry.dev === identity.dev &&
    entry.ino === identity.ino &&
    hasTrustedFileFacts(entry.uid, entry.mode)
  );
}

/** Verifies asynchronously that every made copy file keeps its exact identity. */
export async function requireMadeCopies(
  made: ReadonlyMap<string, CheckedSource>,
): Promise<void> {
  for (const [file, identity] of made) {
    const entry = await lstat(file, { bigint: true }).catch(
      (): undefined => undefined,
    );
    if (!isMadeCopy(entry, identity)) throw copyFolderChanged();
  }
}

/** Synchronous variant for the window between SQLite open and its first read. */
export function requireMadeCopiesSync(
  made: ReadonlyMap<string, CheckedSource>,
): void {
  for (const [file, identity] of made) {
    const entry = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!isMadeCopy(entry, identity)) throw copyFolderChanged();
  }
}

function isMadeNameSet(
  names: readonly string[] | undefined,
  made: ReadonlyMap<string, CheckedSource>,
): boolean {
  const want = [...made.keys()].map((file) => basename(file)).sort();
  const got = names === undefined ? undefined : [...names].sort();
  return (
    got !== undefined &&
    got.length === want.length &&
    got.every((name, index) => name === want[index])
  );
}

/** Verifies asynchronously that `folder` holds exactly the made copy filenames. */
export async function requireMadeNames(
  folder: string,
  made: ReadonlyMap<string, CheckedSource>,
): Promise<void> {
  const names = await readdir(folder).catch((): undefined => undefined);
  if (!isMadeNameSet(names, made)) throw copyFolderChanged();
}

/** Synchronous variant for the window between SQLite open and its first read. */
export function requireMadeNamesSync(
  folder: string,
  made: ReadonlyMap<string, CheckedSource>,
): void {
  let names: string[] | undefined;
  try {
    names = readdirSync(folder);
  } catch {
    names = undefined;
  }
  if (!isMadeNameSet(names, made)) throw copyFolderChanged();
}
