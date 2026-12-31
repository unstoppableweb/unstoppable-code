import { createHash, randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, posix, resolve } from 'node:path';

import {
  createNamespaceBackupRecord,
  namespaceBackupPathError,
  type NamespaceBackupRecord,
} from '../../../storage/backup-record';
import { STORAGE_OWNERSHIP } from '../../../storage/storage-ownership.generated';
import type { StorageOwnershipRow } from '../../../storage/writer-authority';
import {
  FileSetBackupError,
  copyFileSet,
  fileSetDigest,
  fileSetManifest,
  isOccupied,
  resolveInsideDataRoot,
  syncFile,
  whenMissing,
} from '../../file-set-backup';

/*
 * Backup and tested restore of the chat store (CAN-7167): every scope's
 * chat_storage_v2 folder and its chat_storage_manifests file, under the data
 * root and each workspace, taken and restored together while the chat writer
 * is stopped. A format 4 checkpoint marker names absolute paths, so a restore
 * only ever puts each scope back where it was, under the same data root.
 * Dormant: no production code calls it, and it issues records only while the
 * rows are required_before_flip.
 */

export const CHAT_STORAGE_ROLLBACK_MIGRATION = 'restoreChatStorageBackup';
export const CHAT_STORAGE_BACKUPS_FOLDER = 'backups/chat-storage';

/** The two rows, each with the folder name it has in every workspace root. */
const ROWS = [
  { id: 'chat_storage_v2', folder: 'chat-storage-v2' },
  { id: 'chat_storage_manifests', folder: 'chat-storage-manifests' },
] as const;
type RowId = (typeof ROWS)[number]['id'];

const CONTAINERS: readonly string[] = ['app-workspaces', 'workspaces'];
const BACKUP_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const RESTORE_TEST = /^[A-Za-z0-9][A-Za-z0-9_-]*\.restore-test-[0-9a-f-]{36}$/;
const ORIGIN = 'origin.json';
const RECORDS = 'records.json';
const RESTORE_JOURNAL = 'restore-journal.json';

export type ChatStorageBackupErrorCode =
  | 'INSUFFICIENT_SPACE'
  | 'DATA_ROOT_MOVED'
  | 'NO_RECORDS';

/** A refusal this module adds to the file-set backup's own. */
export class ChatStorageBackupError extends Error {
  public readonly code: ChatStorageBackupErrorCode;

  public constructor(code: ChatStorageBackupErrorCode, message: string) {
    super(message);
    this.name = 'ChatStorageBackupError';
    this.code = code;
  }
}

interface FamilyOptions {
  /** The data root the chat store and its backups live in. */
  readonly dataRoot: string;
  /** Trusted host proof that a path is outside every checkout. */
  readonly isOutsideCheckouts: (dataRootRelativePath: string) => boolean;
  /** The host's folder flush; any answer but `flushed` refuses. */
  readonly syncDirectory: (path: string) => Promise<'flushed' | 'unsupported'>;
  /** Host fact: a file flush needs a handle opened for writing (Windows). */
  readonly flushRequiresWriteHandle: boolean;
  /** Runs `operation` with every chat writer of the data root stopped. */
  readonly quiesce: <T>(operation: () => Promise<T>) => Promise<T>;
  /** Free bytes on the data root's volume, read before anything is written. */
  readonly freeBytes: (path: string) => Promise<number>;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly clock?: () => number;
}

export interface ChatStorageBackupOptions extends FamilyOptions {
  /** The backup's folder name under {@link CHAT_STORAGE_BACKUPS_FOLDER}. */
  readonly name: string;
}

/** What a confirmed restore is about to replace, logged before any change. */
export interface ChatStorageNewerLoss {
  readonly backupPath: string;
  /** Data-root-relative folders that differ from the backup. */
  readonly folders: readonly string[];
}

export interface ChatStorageRestoreOptions extends FamilyOptions {
  /**
   * Restores over chats changed since the backup, moving the current folders
   * aside. Only a person's explicit confirmation sets it.
   */
  readonly acceptNewerLoss?: {
    readonly confirmedBy: 'person';
    readonly log: (loss: ChatStorageNewerLoss) => void;
  };
}

export interface ChatStorageRestoreResult {
  /** Data-root-relative folders this run replaced or removed. */
  readonly restored: readonly string[];
  /** Data-root-relative folder holding the folders moved aside, if any. */
  readonly setAside?: string;
}

type Flush = (folder: string) => Promise<void>;

/** One row's folders by data-root-relative path, each with its digest. */
type Subtrees = ReadonlyMap<string, string>;

function unverified(message: string): FileSetBackupError {
  return new FileSetBackupError('BACKUP_UNVERIFIED', message);
}

function confirmedFlush(syncDirectory: FamilyOptions['syncDirectory']): Flush {
  return async (folder) => {
    if ((await syncDirectory(folder)) !== 'flushed')
      throw unverified('A folder flush was not confirmed.');
  };
}

/**
 * Creates `folder` and any missing ancestors below `anchor`, then flushes the
 * parent of every folder from just below `anchor` down to `folder`, top down,
 * whether or not this call created it. The path is durable before anything is
 * moved into it, even when an earlier run created it and its flush failed.
 */
async function makeFolder(
  folder: string,
  anchor: string,
  flush: Flush,
): Promise<void> {
  const top = resolve(anchor);
  const chain: string[] = [];
  for (let path = resolve(folder); path !== top; path = dirname(path)) {
    if (path === dirname(path))
      throw unverified(`${folder} is not inside ${anchor}.`);
    chain.unshift(path);
  }
  await mkdir(folder, { recursive: true });
  for (const path of chain) await flush(dirname(path));
}

function hostPath(root: string, relative: string): string {
  return join(root, ...relative.split(posix.sep));
}

function isFields(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertRequiredBeforeFlip(rows: readonly StorageOwnershipRow[]): void {
  for (const { id } of ROWS) {
    const row = rows.find((candidate) => candidate.id === id);
    if (
      row?.backupPolicy !== 'required_before_flip' ||
      row.backupShape !== 'namespace_backup'
    )
      throw new FileSetBackupError(
        'NOT_REQUIRED_BEFORE_FLIP',
        `The ${id} row is not a required_before_flip namespace_backup row.`,
      );
  }
}

/**
 * The data-root-relative path of `folder` in every workspace root under
 * `root` that has it: the root itself and each workspace. Symbolic links are
 * refused, so nothing outside the data root is read or replaced.
 */
async function findFolders(root: string, folder: string): Promise<string[]> {
  const found: string[] = [];
  const consider = async (relative: string): Promise<void> => {
    const stats = await lstat(hostPath(root, relative)).catch(
      whenMissing(null),
    );
    if (stats === null) return;
    if (!stats.isDirectory())
      throw unverified(`${relative} is not a regular folder.`);
    found.push(relative);
  };
  await consider(folder);
  for (const container of CONTAINERS) {
    const stats = await lstat(join(root, container)).catch(whenMissing(null));
    if (stats === null) continue;
    if (!stats.isDirectory()) throw unverified(`${container} is not a folder.`);
    for (const workspaceId of (await readdir(join(root, container))).sort()) {
      const workspace = await lstat(join(root, container, workspaceId));
      if (workspace.isSymbolicLink())
        throw unverified(`${container}/${workspaceId} is a symbolic link.`);
      if (workspace.isDirectory())
        await consider(`${container}/${workspaceId}/${folder}`);
    }
  }
  return found;
}

/** Each of a row's folders under `root`, with the digest of its contents. */
async function rowSubtrees(root: string, folder: string): Promise<Subtrees> {
  const subtrees = new Map<string, string>();
  for (const relative of await findFolders(root, folder))
    subtrees.set(
      relative,
      fileSetDigest(await fileSetManifest(hostPath(root, relative))),
    );
  return subtrees;
}

/** The bytes a row's folders hold under `root`. */
async function rowBytes(root: string, folder: string): Promise<number> {
  let total = 0;
  for (const relative of await findFolders(root, folder))
    total += await treeBytes(hostPath(root, relative));
  return total;
}

/** The bytes the files under `path` hold. */
async function treeBytes(path: string): Promise<number> {
  const manifest = await fileSetManifest(path);
  if (manifest.kind !== 'directory') return 0;
  let total = 0;
  for (const file of manifest.files) total += file.bytes;
  return total;
}

/** A row's digest binds the data root it was taken from and every folder's digest. */
function rowDigest(dataRoot: string, subtrees: Subtrees): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        dataRoot,
        subtrees: [...subtrees.entries()].sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0,
        ),
      }),
    )
    .digest('hex');
}

async function writeDurably(
  path: string,
  text: string,
  flush: Flush,
  writeHandle: boolean,
): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, text, { flag: 'wx' });
  await syncFile(temporary, writeHandle);
  await rename(temporary, path);
  await flush(dirname(path));
}

/**
 * Removes earlier backup folders that never got their records, and restore
 * test copies: what a backup that crashed part-way leaves behind. Set-aside
 * and staging folders beside a backup belong to a restore and are kept.
 */
async function removeUnfinishedBackups(
  folder: string,
  flush: Flush,
): Promise<void> {
  const names = await readdir(folder).catch(whenMissing<string[]>([]));
  let removed = false;
  for (const name of names) {
    if (!BACKUP_NAME.test(name) && !RESTORE_TEST.test(name)) continue;
    if (
      BACKUP_NAME.test(name) &&
      (await isOccupied(join(folder, name, RECORDS)))
    )
      continue;
    await rm(join(folder, name), { recursive: true, force: true });
    removed = true;
  }
  if (removed) await flush(folder);
}

/**
 * Take a verified backup of the chat store into
 * `<CHAT_STORAGE_BACKUPS_FOLDER>/<name>` and return its two `namespace_backup`
 * records. With every chat writer stopped, it refuses before writing when the
 * volume can't hold the copy and its restore test; copies and flushes each
 * folder; checks the source unchanged and the copy equal to it; restore-tests
 * the copy into a scratch folder; and writes the records last, so a folder
 * without them is never restorable and the next backup removes it.
 */
export async function backupChatStorage(
  options: ChatStorageBackupOptions,
): Promise<readonly NamespaceBackupRecord[]> {
  const clock = options.clock ?? Date.now;
  const flush = confirmedFlush(options.syncDirectory);
  const writeHandle = options.flushRequiresWriteHandle;
  const rows = options.ownership ?? STORAGE_OWNERSHIP;
  assertRequiredBeforeFlip(rows);
  const backupPath = `${CHAT_STORAGE_BACKUPS_FOLDER}/${options.name}`;
  const pathError = BACKUP_NAME.test(options.name)
    ? namespaceBackupPathError(backupPath, options.isOutsideCheckouts)
    : 'The backup name must be letters, digits, "-" and "_".';
  if (pathError !== undefined) throw unverified(pathError);
  return options.quiesce(async () => {
    const root = options.dataRoot;
    const dataRoot = await realpath(root);
    const base = await resolveInsideDataRoot(root, backupPath);
    await removeUnfinishedBackups(dirname(base), flush);
    if (await isOccupied(base))
      throw unverified('The backup path already exists.');
    let bytes = 0;
    for (const { folder } of ROWS) bytes += await rowBytes(root, folder);
    const free = await options.freeBytes(root);
    if (free < bytes * 2)
      throw new ChatStorageBackupError(
        'INSUFFICIENT_SPACE',
        `The backup needs ${String(bytes * 2)} free bytes and the volume has ${String(free)}. Nothing was written.`,
      );
    const createdAt = new Date(clock()).toISOString();
    const before = new Map<RowId, Subtrees>();
    for (const { id, folder } of ROWS)
      before.set(id, await rowSubtrees(root, folder));
    try {
      await mkdir(base, { recursive: true });
      for (const { id } of ROWS) {
        await mkdir(join(base, id), { recursive: true });
        for (const relative of before.get(id)?.keys() ?? []) {
          const source = hostPath(root, relative);
          const target = hostPath(join(base, id), relative);
          await makeFolder(dirname(target), join(base, id), flush);
          const folders = await copyFileSet(
            source,
            target,
            await fileSetManifest(source),
            writeHandle,
          );
          for (const copied of folders) await flush(copied);
        }
        await flush(join(base, id));
      }
      await flush(base);
      for (
        let folder = base;
        folder !== dataRoot && folder !== dirname(folder);
        folder = dirname(folder)
      )
        await flush(dirname(folder));
      const records: NamespaceBackupRecord[] = [];
      for (const { id, folder } of ROWS) {
        const live = await rowSubtrees(root, folder);
        const wanted = before.get(id) ?? new Map<string, string>();
        if (rowDigest(dataRoot, live) !== rowDigest(dataRoot, wanted))
          throw new FileSetBackupError(
            'NOT_QUIESCED',
            'The chats changed while they were copied.',
          );
        const copy = await rowSubtrees(join(base, id), folder);
        if (rowDigest(dataRoot, copy) !== rowDigest(dataRoot, wanted))
          throw unverified('The copy does not match the chats.');
        const scratch = `${base}.restore-test-${randomUUID()}`;
        try {
          for (const relative of wanted.keys()) {
            const source = hostPath(join(base, id), relative);
            await copyFileSet(
              source,
              hostPath(scratch, relative),
              await fileSetManifest(source),
              writeHandle,
            );
          }
          if (
            rowDigest(dataRoot, await rowSubtrees(scratch, folder)) !==
            rowDigest(dataRoot, wanted)
          )
            throw unverified('The restore test does not match the chats.');
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
        const digest = rowDigest(dataRoot, wanted);
        const row = rows.find((candidate) => candidate.id === id);
        records.push(
          createNamespaceBackupRecord(
            {
              namespaceId: id,
              backupPath,
              sourceRevision: `sha256:${digest}`,
              schemaVersion: row?.schemaVersion ?? 'none',
              createdAt,
              verifiedBy: { algorithm: 'sha256', digest },
              rollbackMigration: CHAT_STORAGE_ROLLBACK_MIGRATION,
              restoreTestedAt: new Date(
                Math.max(clock(), Date.parse(createdAt)),
              ).toISOString(),
            },
            { rows, isOutsideCheckouts: options.isOutsideCheckouts },
          ),
        );
      }
      await writeDurably(
        join(base, ORIGIN),
        JSON.stringify({ version: 1, dataRoot }),
        flush,
        writeHandle,
      );
      await writeDurably(
        join(base, RECORDS),
        JSON.stringify(records),
        flush,
        writeHandle,
      );
      return records;
    } catch (error) {
      // The next backup removes a folder this cleanup leaves behind.
      await rm(base, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  });
}

/** An unfinished restore: where it moves folders aside and stages copies. */
interface Journal {
  /** Each row's folders and digests before the restore began. */
  readonly before: ReadonlyMap<RowId, Subtrees>;
  /** Data-root-relative folders beside the backup folder. */
  readonly aside: string;
  readonly staging: string;
}

/** Whether `relative` is a place {@link findFolders} can report for `folder`. */
function isRowFolder(relative: string, folder: string): boolean {
  if (relative === folder) return true;
  const [container = '', workspace = '', last, ...rest] = relative.split('/');
  return (
    rest.length === 0 &&
    last === folder &&
    CONTAINERS.includes(container) &&
    /^[^\\]+$/.test(workspace) &&
    workspace !== '.' &&
    workspace !== '..'
  );
}

function isBeside(path: string, prefix: string, suffix: RegExp): boolean {
  return path.startsWith(prefix) && suffix.test(path.slice(prefix.length));
}

async function readJournal(
  path: string,
  backupPath: string,
): Promise<Journal | undefined> {
  const text = await readFile(path, 'utf8').catch(whenMissing(undefined));
  if (text === undefined) return undefined;
  const another = unverified('Another restore from this backup is unfinished.');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw another;
  }
  if (
    !isFields(value) ||
    value.version !== 1 ||
    !isFields(value.before) ||
    typeof value.aside !== 'string' ||
    typeof value.staging !== 'string' ||
    !isBeside(value.aside, `${backupPath}.pre-restore-`, /^\d+(-\d+)?$/) ||
    !isBeside(value.staging, `${backupPath}.restore-`, /^[0-9a-f-]{36}$/)
  )
    throw another;
  const before = new Map<RowId, Subtrees>();
  for (const { id, folder } of ROWS) {
    const entries = value.before[id];
    if (!isFields(entries)) throw another;
    const subtrees = new Map<string, string>();
    for (const [relative, digest] of Object.entries(entries)) {
      if (typeof digest !== 'string' || !isRowFolder(relative, folder))
        throw another;
      subtrees.set(relative, digest);
    }
    before.set(id, subtrees);
  }
  return { before, aside: value.aside, staging: value.staging };
}

async function writeJournal(
  path: string,
  journal: Journal,
  flush: Flush,
  writeHandle: boolean,
): Promise<void> {
  const before: Record<string, Record<string, string>> = {};
  for (const [id, subtrees] of journal.before)
    before[id] = Object.fromEntries(subtrees);
  await writeDurably(
    path,
    JSON.stringify({
      version: 1,
      before,
      aside: journal.aside,
      staging: journal.staging,
    }),
    flush,
    writeHandle,
  );
}

/** The records a finished backup wrote, or none. */
async function readRecords(base: string): Promise<unknown> {
  const text = await readFile(join(base, RECORDS), 'utf8').catch(
    whenMissing(undefined),
  );
  if (text === undefined)
    throw new ChatStorageBackupError(
      'NO_RECORDS',
      'This backup never finished, so it can’t be restored.',
    );
  try {
    return JSON.parse(text);
  } catch {
    throw unverified('The backup’s records can’t be read.');
  }
}

async function readOrigin(base: string): Promise<string> {
  const unreadable = unverified('The backup’s origin can’t be read.');
  let value: unknown;
  try {
    value = JSON.parse(await readFile(join(base, ORIGIN), 'utf8'));
  } catch {
    throw unreadable;
  }
  if (
    !isFields(value) ||
    value.version !== 1 ||
    typeof value.dataRoot !== 'string'
  )
    throw unreadable;
  return value.dataRoot;
}

/**
 * Puts one row's folders back as the backup has them. A folder that differs
 * is moved aside by rename, on the same volume, and the backup's copy is
 * staged, checked and renamed into place. A folder already as in the backup is
 * skipped, and one a stopped run already moved aside is only installed, so a
 * rerun resumes.
 */
async function placeRow(
  root: string,
  copyRoot: string,
  folder: string,
  backup: Subtrees,
  before: Subtrees,
  aside: string,
  staging: string,
  flush: Flush,
  writeHandle: boolean,
): Promise<string[]> {
  const changed: string[] = [];
  const now = await rowSubtrees(root, folder);
  const keptNow = await rowSubtrees(aside, folder);
  const paths = [...new Set([...backup.keys(), ...now.keys()])].sort();
  for (const relative of paths) {
    const current = now.get(relative);
    const wanted = backup.get(relative);
    if (current === wanted) continue;
    const was = before.get(relative);
    const keptAlready =
      current === undefined &&
      was !== undefined &&
      keptNow.get(relative) === was;
    if (current !== was && !keptAlready)
      throw unverified(`${relative} changed while it was being restored.`);
    const live = hostPath(root, relative);
    if (current !== undefined) {
      const kept = hostPath(aside, relative);
      await makeFolder(
        dirname(kept),
        hostPath(root, CHAT_STORAGE_BACKUPS_FOLDER),
        flush,
      );
      await rename(live, kept);
      await flush(dirname(kept));
      await flush(dirname(live));
    } else if (keptAlready) {
      // A stopped run moved it aside; make that move durable before installing.
      await flush(dirname(hostPath(aside, relative)));
      if (await isOccupied(dirname(live))) await flush(dirname(live));
    }
    if (wanted !== undefined) {
      const source = hostPath(copyRoot, relative);
      const staged = hostPath(staging, relative);
      await rm(staged, { recursive: true, force: true });
      const folders = await copyFileSet(
        source,
        staged,
        await fileSetManifest(source),
        writeHandle,
      );
      for (const copied of folders) await flush(copied);
      if (fileSetDigest(await fileSetManifest(staged)) !== wanted)
        throw unverified(`The staged ${relative} does not match its backup.`);
      await makeFolder(dirname(live), root, flush);
      await rename(staged, live);
      await flush(dirname(live));
    }
    changed.push(relative);
  }
  return changed;
}

/**
 * The rollback migration the chat store's records name. With every chat
 * writer stopped, it checks the backup against both records, refuses a data
 * root other than the one the backup was taken from (format 4 markers name
 * absolute paths), and refuses chats changed since the backup unless a person
 * confirmed the loss. Replaced folders are moved aside beside the backup,
 * never deleted, and a journal there makes an interrupted restore resume.
 */
export async function restoreChatStorageBackup(
  records: readonly NamespaceBackupRecord[],
  options: ChatStorageRestoreOptions,
): Promise<ChatStorageRestoreResult> {
  const clock = options.clock ?? Date.now;
  const rows = options.ownership ?? STORAGE_OWNERSHIP;
  const flush = confirmedFlush(options.syncDirectory);
  const writeHandle = options.flushRequiresWriteHandle;
  const verified = new Map<RowId, NamespaceBackupRecord>();
  for (const record of records) {
    const checked = createNamespaceBackupRecord(record, {
      rows,
      isOutsideCheckouts: options.isOutsideCheckouts,
    });
    const row = ROWS.find(({ id }) => id === checked.namespaceId);
    if (
      row === undefined ||
      verified.has(row.id) ||
      checked.rollbackMigration !== CHAT_STORAGE_ROLLBACK_MIGRATION ||
      checked.verifiedBy.algorithm !== 'sha256' ||
      posix.dirname(checked.backupPath) !== CHAT_STORAGE_BACKUPS_FOLDER ||
      !BACKUP_NAME.test(posix.basename(checked.backupPath))
    )
      throw unverified(
        'These records are not a chat storage backup this build reads.',
      );
    verified.set(row.id, checked);
  }
  const paths = new Set(
    [...verified.values()].map((record) => record.backupPath),
  );
  const backupPath = verified.get('chat_storage_v2')?.backupPath;
  if (
    verified.size !== ROWS.length ||
    paths.size !== 1 ||
    backupPath === undefined
  )
    throw unverified(
      'A chat storage restore needs both rows’ records from one backup.',
    );
  return options.quiesce(async () => {
    const root = options.dataRoot;
    const dataRoot = await realpath(root);
    const base = await resolveInsideDataRoot(root, backupPath);
    const written = await readRecords(base);
    if (JSON.stringify(written) !== JSON.stringify(records))
      throw unverified('The backup’s records are not these records.');
    const origin = await readOrigin(base);
    if (origin !== dataRoot)
      throw new ChatStorageBackupError(
        'DATA_ROOT_MOVED',
        'This backup was taken from another data root, so its chats can’t be put back here. Nothing was restored.',
      );
    const backup = new Map<RowId, Subtrees>();
    for (const { id, folder } of ROWS) {
      const copy = await rowSubtrees(join(base, id), folder);
      if (rowDigest(dataRoot, copy) !== verified.get(id)?.verifiedBy.digest)
        throw unverified('The backup does not match its records.');
      backup.set(id, copy);
    }
    const journalPath = join(base, RESTORE_JOURNAL);
    let journal = await readJournal(journalPath, backupPath);
    if (journal !== undefined) {
      const leftover = hostPath(root, journal.staging);
      await rm(leftover, { recursive: true, force: true });
      await flush(dirname(leftover));
    }
    const now = new Map<RowId, Subtrees>();
    for (const { id, folder } of ROWS)
      now.set(id, await rowSubtrees(root, folder));
    const differing = (state: ReadonlyMap<RowId, Subtrees>): string[] =>
      ROWS.flatMap(({ id }) => {
        const have = state.get(id) ?? new Map<string, string>();
        const want = backup.get(id) ?? new Map<string, string>();
        return [...new Set([...have.keys(), ...want.keys()])]
          .filter((relative) => have.get(relative) !== want.get(relative))
          .sort();
      });
    const restored: string[] = [];
    if (differing(now).length > 0) {
      let staged = 0;
      for (const { id } of ROWS) {
        const have = now.get(id) ?? new Map<string, string>();
        for (const [relative, digest] of backup.get(id) ??
          new Map<string, string>())
          if (have.get(relative) !== digest)
            staged += await treeBytes(hostPath(join(base, id), relative));
      }
      const free = await options.freeBytes(root);
      if (free < staged)
        throw new ChatStorageBackupError(
          'INSUFFICIENT_SPACE',
          `The restore needs ${String(staged)} free bytes to stage its copies and the volume has ${String(free)}. Nothing was restored.`,
        );
      const kept = new Map<RowId, Subtrees>();
      if (journal !== undefined)
        for (const { id, folder } of ROWS)
          kept.set(
            id,
            await rowSubtrees(hostPath(root, `${journal.aside}/${id}`), folder),
          );
      const inProgress =
        journal !== undefined &&
        ROWS.every(({ id }) => {
          const have = now.get(id) ?? new Map<string, string>();
          const was = journal?.before.get(id) ?? new Map<string, string>();
          const want = backup.get(id) ?? new Map<string, string>();
          const aside = kept.get(id) ?? new Map<string, string>();
          return [
            ...new Set([...have.keys(), ...was.keys(), ...want.keys()]),
          ].every(
            (relative) =>
              have.get(relative) === was.get(relative) ||
              have.get(relative) === want.get(relative) ||
              (have.get(relative) === undefined &&
                was.get(relative) !== undefined &&
                aside.get(relative) === was.get(relative)),
          );
        });
      if (journal === undefined || !inProgress) {
        const empty = ROWS.every(({ id }) => (now.get(id)?.size ?? 0) === 0);
        if (journal !== undefined || !empty) {
          const folders = differing(now);
          if (options.acceptNewerLoss?.confirmedBy !== 'person')
            throw new FileSetBackupError(
              'NEWER_STATE',
              `Changed since the backup: ${folders.join(', ')}. Nothing was restored.`,
            );
          options.acceptNewerLoss.log({ backupPath, folders });
        }
        const asideBase = `${backupPath}.pre-restore-${String(clock())}`;
        let aside = asideBase;
        for (let n = 1; await isOccupied(hostPath(root, aside)); n += 1)
          aside = `${asideBase}-${String(n)}`;
        journal = {
          before: now,
          aside,
          staging: `${backupPath}.restore-${randomUUID()}`,
        };
        await writeJournal(journalPath, journal, flush, writeHandle);
      }
      for (const { id, folder } of ROWS)
        restored.push(
          ...(await placeRow(
            root,
            join(base, id),
            folder,
            backup.get(id) ?? new Map<string, string>(),
            journal.before.get(id) ?? new Map<string, string>(),
            hostPath(root, `${journal.aside}/${id}`),
            hostPath(root, `${journal.staging}/${id}`),
            flush,
            writeHandle,
          )),
        );
      const after = new Map<RowId, Subtrees>();
      for (const { id, folder } of ROWS)
        after.set(id, await rowSubtrees(root, folder));
      if (differing(after).length > 0)
        throw unverified('The restored chats do not match the backup.');
    }
    if (journal === undefined) return { restored };
    const parents = new Set<string>();
    for (const { id } of ROWS) {
      const asideRoot = hostPath(root, `${journal.aside}/${id}`);
      for (const relative of new Set([
        ...(journal.before.get(id)?.keys() ?? []),
        ...(backup.get(id)?.keys() ?? []),
      ]))
        for (const folder of [
          hostPath(root, relative),
          hostPath(asideRoot, relative),
        ])
          if (await isOccupied(folder)) parents.add(dirname(folder));
    }
    for (const parent of [...parents].sort()) await flush(parent);
    const staging = hostPath(root, journal.staging);
    await rm(staging, { recursive: true, force: true });
    await flush(dirname(staging));
    await rm(journalPath, { force: true });
    await flush(base);
    return (await isOccupied(hostPath(root, journal.aside)))
      ? { restored, setAside: journal.aside }
      : { restored };
  });
}
