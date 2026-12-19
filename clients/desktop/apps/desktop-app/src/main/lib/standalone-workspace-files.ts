import {
  ensureWorkspaceWriteDirectory,
  withCoworkWrite,
  withWorkspaceDirectoryWrite,
} from './cowork-folder-guard';
import { constants as fsConstants, type Stats } from 'node:fs';
import {
  access,
  copyFile,
  lstat,
  open,
  readFile,
  readdir,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
} from '@canopy/core-runtime/storage';
import type {
  ClipboardAttachmentData,
  StandaloneAttachmentMeta,
  StandaloneNoteMeta,
  StandalonePromptSnippetMeta,
  StandaloneReadNoteResponse,
  StandaloneReadPromptResponse,
} from '@canopy/desktop-shared/types';
import { normalizeCloudAttachmentFilenameStem } from '@canopy/protocol/cloud-attachments';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { guardBotEntry } from '../bots/bot-entry-guard';
import {
  getBotHomeDirForProjectId,
  getCoworkWorkspaceRootDir,
  getDataDir,
} from './paths';
import { createDirectoryDurably } from './atomic-file';
import { createWorkspaceItemStoreLocks } from '@canopy/core-runtime/node/workspace/workspace-note-items';
import { withCoworkAttachmentStoreLock } from '@canopy/core-runtime/node/workspace/cowork-attachments';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { type InstalledItemFile, installItemFile } from './item-file-install';
import { logMainProcessWarn } from './main-process-logging';
import { isRecord } from './type-guards';
import { getCoworkManagedSubdir } from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import { isPathInside } from './path-safety';
import {
  checkedAttachmentDirectory,
  isSafeAttachmentLeaf,
  statAttachmentPath,
} from './chat-draft-attachment-files';
import { getCoworkRootDecision } from './workspace-registry';
import { parseFrontmatterAndBody } from './frontmatter';

/**
 * Resolves the legacy chat-project id (`projectId`) to the migrated cowork
 * workspace's working directory (its managed home, or an attached external
 * folder — see {@link getCoworkWorkspaceRootDir}). A Bot uses its home: a
 * custom Bot its own (CAN-7410), the default Bot the Orchestrator home.
 * Notes/prompts/attachments live under the brand-managed subdir.
 */
function getProjectHomeDir(projectId: string): string {
  if (isBotProjectId(projectId)) {
    return getBotHomeDirForProjectId(projectId);
  }
  return getCoworkWorkspaceRootDir(resolveCoworkWorkspaceId(projectId));
}

/**
 * A notes, prompts or attachments folder of the project's home. For a
 * custom Bot every read and write runs the Bot entry guard on the folder
 * first (CAN-7448): nothing is read or written for a Bot that is gone,
 * archived or hidden by Labs, or through a link in its folder. Every other
 * project returns the folder at once.
 */
async function projectItemsDir(
  projectId: string,
  kind: 'notes' | 'prompts' | 'attachments',
): Promise<string> {
  const dir = getCoworkManagedSubdir(getProjectHomeDir(projectId), kind);
  // Covers the hidden date record too: its folder is this folder's parent,
  // and the record itself is opened without following a link (CAN-4735).
  await guardBotEntry(projectId, [dir]);
  return dir;
}

function inferTitleFromMarkdown(id: string, content: string): string {
  const heading = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return heading || id.replace(/-/g, ' ');
}

async function ensureDir(path: string): Promise<void> {
  await ensureWorkspaceWriteDirectory(path);
  // A folder under the data root is made durable up to it (CAN-4735); a
  // user's own Cowork folder keeps only the item folder's flush.
  const dataRoot = getDataDir();
  if (isPathInside(dataRoot, path))
    await createDirectoryDurably(path, { dataRoot });
}

/** Refuses a Cowork note or prompt write once Electron main no longer owns the Cowork folder (CAN-4735). */
export function assertCoworkItemWriteAllowed(): void {
  assertStorageWriteAllowed(
    'cowork_managed_dir',
    'electron_main',
    STORAGE_OWNERSHIP,
  );
}

function isoTime(value: unknown): string | undefined {
  const time =
    value instanceof Date
      ? value
      : typeof value === 'string'
        ? new Date(value)
        : undefined;
  return time && !Number.isNaN(time.getTime()) ? time.toISOString() : undefined;
}

/**
 * When each note or prompt was created, in a hidden record beside its folder
 * (`.notes-dates.json`, `.prompts-dates.json`): a save replaces the file, so
 * its birth time no longer dates it (CAN-4735). The items keep their format,
 * and one with no entry is dated by its file. Each record is written only
 * under its folder's lock.
 */
function itemDatesFile(dir: string): string {
  return join(dirname(dir), `.${basename(dir)}-dates.json`);
}

/**
 * One writer of a folder's date record at a time, in this process: every
 * Cowork save and delete reads and writes the record under it, the fork's
 * saves included. Order: the core provider's store lock (when held), then
 * this one; nothing under it takes a provider lock (CAN-4735).
 */
const withItemDatesLock = createWorkspaceItemStoreLocks();

/** Creation dates by item ID; a Map, so no ID resolves to an inherited key. */
type ItemDates = Map<string, string>;

/**
 * The stored dates, or null when the record can't be used: unreadable, not
 * a regular file, not JSON, or not version 1 with an items object. Only a
 * regular file is opened, without following a link or waiting on a FIFO
 * where the platform has those flags (Windows doesn't), and the open file
 * must be the one checked.
 */
async function readItemDates(dir: string): Promise<ItemDates | null> {
  let raw: string;
  try {
    const record = itemDatesFile(dir);
    const checked = await lstat(record);
    if (!checked.isFile()) return null;
    const handle = await open(
      record,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
    try {
      const opened = await handle.stat();
      if (
        !opened.isFile() ||
        opened.dev !== checked.dev ||
        opened.ino !== checked.ino
      )
        return null;
      raw = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(String(errnoCode(error)))
      ? new Map()
      : null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  // Another format (a newer app's, an outside edit) is left as it is.
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.items))
    return null;
  const dates: ItemDates = new Map();
  for (const [id, entry] of Object.entries(parsed.items)) {
    const createdAt = isRecord(entry) ? isoTime(entry.createdAt) : undefined;
    if (createdAt) dates.set(id, createdAt);
  }
  return dates;
}

/**
 * Records creation dates (undefined drops one) in `dates` and on disk; an
 * empty record is removed. Never fails the write: the item is then dated by
 * its file, and a record that cannot be read is left as it is. A new record
 * is private to the user. Resolves whether the record on disk now holds
 * these dates.
 */
async function recordItemDates(
  dir: string,
  dates: ItemDates | null,
  changes: ReadonlyArray<readonly [string, string | undefined]>,
): Promise<boolean> {
  if (dates === null) return false;
  try {
    let changed = false;
    for (const [id, createdAt] of changes) {
      if (dates.get(id) === createdAt) continue;
      changed = true;
      if (createdAt === undefined) dates.delete(id);
      else dates.set(id, createdAt);
    }
    if (!changed) return true;
    if (dates.size === 0) {
      await rm(itemDatesFile(dir), { force: true });
      return true;
    }
    const items = Object.fromEntries(
      Array.from(dates, ([id, createdAt]) => [id, { createdAt }]),
    );
    await installItemFile(
      itemDatesFile(dir),
      JSON.stringify({ version: 1, items }, null, 2),
    );
    return true;
  } catch (error) {
    logMainProcessWarn(
      '[workspace-items] could not record an item creation date',
      error,
    );
    return false;
  }
}

/** Drops a removed Cowork item's creation date (CAN-4735); never fails. */
export async function forgetItemDate(dir: string, id: string): Promise<void> {
  await withItemDatesLock(itemDatesFile(dir), async () => {
    await recordItemDates(dir, await readItemDates(dir).catch(() => null), [
      [id, undefined],
    ]);
  });
}

/**
 * Whether the item a save replaces has a file, and the date it keeps: its
 * recorded one, else its file's. With no usable record there is none, so the
 * save reports the new file's date, as reads will.
 */
async function replacedItemDates(
  dir: string,
  existingAbsolutePath: string | undefined,
  itemId: string | undefined,
): Promise<{
  dates: ItemDates | null;
  replacedExists: boolean;
  createdAt: string | undefined;
}> {
  const dates = await readItemDates(dir);
  const replaced =
    itemId && existingAbsolutePath && isPathInside(dir, existingAbsolutePath)
      ? await stat(existingAbsolutePath).catch(() => null)
      : null;
  return {
    dates,
    replacedExists: replaced !== null,
    createdAt:
      replaced && itemId && dates !== null
        ? (dates.get(itemId) ?? replaced.birthtime.toISOString())
        : undefined,
  };
}

/**
 * Saves one Cowork note or prompt file (CAN-4735). For a rename, the new ID
 * gets its date before the new file is installed, and the old ID's date is
 * dropped only after the old file is removed, so a failure at any step leaves
 * the surviving item dated. A failure before the new file lands takes the new
 * ID's date back out. Resolves the creation date readers will see, if the
 * record holds one: after a failed record write, read back.
 */
function installCoworkItem(
  ...args: Parameters<typeof installCoworkItemUnlocked>
): ReturnType<typeof installCoworkItemUnlocked> {
  return withItemDatesLock(itemDatesFile(args[0]), () =>
    installCoworkItemUnlocked(...args),
  );
}

async function installCoworkItemUnlocked(
  dir: string,
  target: { id: string; absolutePath: string },
  data: string,
  itemId: string | undefined,
  existingAbsolutePath: string | undefined,
  onLanded?: (installed: InstalledItemFile) => void,
): Promise<string | undefined> {
  const { dates, replacedExists, createdAt } = await replacedItemDates(
    dir,
    existingAbsolutePath,
    itemId,
  );
  const renamedFrom =
    itemId !== undefined &&
    existingAbsolutePath !== undefined &&
    target.absolutePath !== existingAbsolutePath &&
    isPathInside(dir, existingAbsolutePath)
      ? itemId
      : undefined;
  // An edit the user may not make is refused before the record is touched.
  if (replacedExists && renamedFrom === undefined)
    await access(target.absolutePath, fsConstants.W_OK);
  // A new file drops a stale date for its name.
  let recordFailed = !(await recordItemDates(dir, dates, [
    [target.id, createdAt],
  ]));
  // An object, so the read after the install is not narrowed away.
  const install = { landed: false };
  try {
    await installItemFile(target.absolutePath, data, 'default', (installed) => {
      install.landed = true;
      onLanded?.(installed);
    });
  } catch (error) {
    if (!install.landed && renamedFrom !== undefined)
      await recordItemDates(dir, dates, [[target.id, undefined]]);
    throw error;
  }
  if (renamedFrom !== undefined && existingAbsolutePath !== undefined) {
    await rm(existingAbsolutePath, { force: true });
    if (!(await recordItemDates(dir, dates, [[renamedFrom, undefined]])))
      recordFailed = true;
  }
  if (!recordFailed) return createdAt;
  // A write can fail after its record landed, or a later write can carry an
  // earlier one's dates, so the record says what readers will see.
  return (await readItemDates(dir))?.get(target.id);
}

const PORTABLE_FILENAME_MAX_BYTES = 255;

function truncateToUtf8Bytes(value: string, maxBytes: number): string {
  let result = '';
  let bytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}

function preservedWorkspaceItemTarget(
  dir: string,
  id: string,
): { id: string; absolutePath: string; filename: string } {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new Error('Invalid preserved workspace item id');
  }
  const filename = `${id}.md`;
  return { id, absolutePath: join(dir, filename), filename };
}

async function listMarkdownIds(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => entry.name.slice(0, -3))
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  } catch {
    return [];
  }
}

export const ATTACHMENT_EXTENSION_TOO_LONG_MESSAGE =
  'Attachment filename extension is too long';

function uniquePathCandidate(
  dir: string,
  normalizedBase: string,
  counter: number,
  extension: string,
  maxFilenameBytes?: number,
): { id: string; absolutePath: string; filename: string } {
  const suffix = counter === 1 ? '' : `-${counter}`;
  const baseByteBudget =
    maxFilenameBytes === undefined
      ? Number.POSITIVE_INFINITY
      : maxFilenameBytes -
        Buffer.byteLength(extension, 'utf8') -
        Buffer.byteLength(suffix, 'utf8');
  if (baseByteBudget < 1) {
    throw new Error(ATTACHMENT_EXTENSION_TOO_LONG_MESSAGE);
  }
  const boundedBase = Number.isFinite(baseByteBudget)
    ? truncateToUtf8Bytes(normalizedBase, baseByteBudget)
    : normalizedBase;
  const attempt = `${boundedBase}${suffix}`;
  const filename = `${attempt}${extension}`;
  return { id: attempt, absolutePath: join(dir, filename), filename };
}

export async function resolveUniquePath(
  dir: string,
  baseName: string,
  extension: string,
  existingAbsolutePath?: string,
  maxFilenameBytes?: number,
): Promise<{ id: string; absolutePath: string; filename: string }> {
  const normalizedBase =
    normalizeCloudAttachmentFilenameStem(baseName) || 'item';
  let counter = 1;

  while (true) {
    const candidate = uniquePathCandidate(
      dir,
      normalizedBase,
      counter,
      extension,
      maxFilenameBytes,
    );
    if (
      existingAbsolutePath &&
      candidate.absolutePath === existingAbsolutePath
    ) {
      return candidate;
    }
    try {
      await stat(candidate.absolutePath);
      counter += 1;
    } catch {
      return candidate;
    }
  }
}

function errnoCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

/**
 * {@link resolveUniquePath} for attachments, creating the file exclusively:
 * a concurrent import that claims the free name first moves this one to the
 * next suffix instead of being overwritten (CAN-4105).
 */
async function createUniqueAttachment(
  dir: string,
  baseName: string,
  extension: string,
  create: (absolutePath: string) => Promise<boolean | void>,
): Promise<{ absolutePath: string; filename: string }> {
  const normalizedBase =
    normalizeCloudAttachmentFilenameStem(baseName) || 'item';
  for (let counter = 1; ; counter += 1) {
    const candidate = uniquePathCandidate(
      dir,
      normalizedBase,
      counter,
      extension,
      PORTABLE_FILENAME_MAX_BYTES,
    );
    try {
      await stat(candidate.absolutePath);
      continue;
    } catch {
      // Free as far as the listing shows; the exclusive create decides.
    }
    try {
      if ((await create(candidate.absolutePath)) !== false) return candidate;
    } catch (error) {
      if (errnoCode(error) !== 'EEXIST') throw error;
    }
  }
}

export interface CopiedAttachmentFile {
  filename: string;
  absolutePath: string;
  sizeBytes: number;
  createdAt: string;
}

function isSameOpenAttachment(current: Stats | null, opened: Stats): boolean {
  return Boolean(
    current?.isFile() &&
    opened.ino !== 0 &&
    current.ino === opened.ino &&
    current.dev === opened.dev,
  );
}

async function writeOwnedAttachment(
  absolutePath: string,
  read: () => Uint8Array | AsyncIterable<Uint8Array>,
): Promise<Pick<CopiedAttachmentFile, 'createdAt' | 'sizeBytes'>> {
  const handle = await open(absolutePath, 'wx', 0o600);
  let owned: Stats | undefined;
  try {
    try {
      owned = await handle.stat();
      const bytes = read();
      if (bytes instanceof Uint8Array) await handle.writeFile(bytes);
      else for await (const chunk of bytes) await handle.writeFile(chunk);
      const result = await handle.stat();
      if (!result.isFile()) throw new Error('Attachment is not a regular file');
      return {
        sizeBytes: result.size,
        createdAt: result.birthtime.toISOString(),
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    try {
      const current = await statAttachmentPath(absolutePath);
      if (owned && isSameOpenAttachment(current, owned))
        await unlink(absolutePath);
      else if (current)
        logMainProcessWarn(
          'Could not verify ownership of a failed attachment copy',
        );
    } catch (cleanupError) {
      logMainProcessWarn(
        'Could not clean up a failed attachment copy',
        cleanupError,
      );
    }
    throw error;
  }
}

export async function writeStagedOrPromotedAttachment(
  dir: string,
  filename: string,
  read: () => Uint8Array | AsyncIterable<Uint8Array>,
  issuedNames?: Set<string>,
): Promise<CopiedAttachmentFile> {
  const extension = extname(filename);
  const stem = filename.slice(0, filename.length - extension.length);
  let info: Pick<CopiedAttachmentFile, 'createdAt' | 'sizeBytes'> | undefined;
  const target = await createUniqueAttachment(
    dir,
    stem,
    extension,
    async (absolutePath) => {
      const name = basename(absolutePath);
      if (!isSafeAttachmentLeaf(name))
        throw new Error('Invalid attachment filename');
      const key = name.normalize('NFD').toLowerCase();
      if (issuedNames?.has(key)) {
        return false;
      }
      issuedNames?.add(key);
      info = await writeOwnedAttachment(absolutePath, read);
      return true;
    },
  );
  if (!info) throw new Error('Attachment copy did not return metadata');
  return { ...target, ...info };
}

interface CoworkAttachmentStoreTarget {
  readonly dataRoot: string;
  readonly base: string;
  readonly directory: string;
}

function coworkAttachmentStoreTarget(
  projectId: string,
): CoworkAttachmentStoreTarget {
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  const dataRoot = getDataDir();
  const home = getProjectHomeDir(projectId);
  const directory = getCoworkManagedSubdir(home, 'attachments');
  const base = getCoworkRootDecision(workspaceId) === null ? dataRoot : home;
  return { dataRoot, base, directory };
}

export async function withRegularAttachmentSource<Result>(
  path: string,
  copy: (read: () => AsyncIterable<Uint8Array>) => Promise<Result>,
  noFollow = false,
): Promise<Result> {
  if (!(await stat(path)).isFile())
    throw new Error('Attachment is not a regular file');
  const handle = await open(
    path,
    fsConstants.O_RDONLY |
      fsConstants.O_NONBLOCK |
      (noFollow ? (fsConstants.O_NOFOLLOW ?? 0) : 0),
  );
  try {
    if (!(await handle.stat()).isFile())
      throw new Error('Attachment is not a regular file');
    return await copy(() =>
      handle.createReadStream({ autoClose: false, start: 0 }),
    );
  } finally {
    await handle.close().catch((error: unknown) => {
      logMainProcessWarn('Could not close an attachment source', error);
    });
  }
}

/**
 * Runs a retained Cowork attachment write under the cross-process store lock
 * for the project's attachment folder (CAN-9912), bound to the exact folder
 * whose lock it holds: the folder is resolved once before waiting, resolved
 * again after the lock is taken, and the write is refused if the project was
 * rebound to another folder meanwhile. The task only gets the locked target.
 */
async function withCoworkAttachmentLock<T>(
  projectId: string,
  task: (locked: CoworkAttachmentStoreTarget) => Promise<T>,
): Promise<T> {
  const locked = coworkAttachmentStoreTarget(projectId);
  return withCoworkAttachmentStoreLock(
    { ...locked, platform: hostOperatingSystem() },
    () => {
      const current = coworkAttachmentStoreTarget(projectId);
      if (
        current.dataRoot !== locked.dataRoot ||
        current.base !== locked.base ||
        current.directory !== locked.directory
      ) {
        throw new Error(
          'Project attachment folder changed while waiting; try again',
        );
      }
      return task(locked);
    },
  );
}

/** Refuses a write whose resolved folder is not the one whose lock it holds. */
function assertLockedAttachmentDirectory(
  dir: string,
  locked: CoworkAttachmentStoreTarget | undefined,
): void {
  if (locked !== undefined && resolve(dir) !== resolve(locked.directory)) {
    throw new Error(
      'Project attachment folder changed while waiting; try again',
    );
  }
}

export async function promoteStagedCoworkAttachment(
  projectId: string,
  source: string,
): Promise<CopiedAttachmentFile> {
  return withCoworkAttachmentLock(projectId, (locked) =>
    withCoworkWrite(projectId, async () => {
      const dir = await checkedAttachmentDirectory(
        locked.base,
        locked.directory,
        true,
      );
      if (!dir) throw new Error('Project attachment directory is unavailable');
      return withRegularAttachmentSource(
        source,
        (read) => writeStagedOrPromotedAttachment(dir, basename(source), read),
        true,
      );
    }),
  );
}

async function copyAttachmentFileToDirUnchecked(
  dir: string,
  sourcePath: string,
): Promise<CopiedAttachmentFile> {
  const sourceInfo = await stat(sourcePath);
  const sourceName = basename(sourcePath);
  const extension = extname(sourceName);
  const target = await createUniqueAttachment(
    dir,
    sourceName.slice(0, sourceName.length - extension.length) || 'attachment',
    extension,
    (absolutePath) =>
      copyFile(sourcePath, absolutePath, fsConstants.COPYFILE_EXCL),
  );
  const info = await stat(target.absolutePath);
  return {
    filename: target.filename,
    absolutePath: target.absolutePath,
    sizeBytes: info.size || sourceInfo.size,
    createdAt: info.birthtime.toISOString(),
  };
}

async function writeClipboardAttachmentToDirUnchecked(
  dir: string,
  item: ClipboardAttachmentData,
): Promise<CopiedAttachmentFile> {
  const extension = extname(item.filename);
  const stem =
    item.filename.slice(0, item.filename.length - extension.length) ||
    'clipboard';
  const target = await createUniqueAttachment(
    dir,
    stem,
    extension,
    async (absolutePath) => {
      try {
        await writeFile(absolutePath, item.data, { flag: 'wx' });
      } catch (error) {
        // EEXIST means another writer owns the file; never remove it.
        if (errnoCode(error) !== 'EEXIST')
          await rm(absolutePath, { force: true }).catch(() => undefined);
        throw error;
      }
    },
  );
  let info;
  try {
    info = await stat(target.absolutePath);
  } catch (error) {
    await rm(target.absolutePath, { force: true }).catch(() => undefined);
    throw error;
  }
  return {
    filename: target.filename,
    absolutePath: target.absolutePath,
    sizeBytes: info.size,
    createdAt: info.birthtime.toISOString(),
  };
}

function resolveWorkspacePath(baseDir: string, relativePath: string): string {
  const absolutePath = resolve(baseDir, relativePath);
  if (!isPathInside(baseDir, absolutePath)) {
    throw new Error('Invalid project path');
  }
  return absolutePath;
}

export async function listNotes(
  projectId: string,
): Promise<StandaloneNoteMeta[]> {
  const dir = await projectItemsDir(projectId, 'notes');
  const ids = await listMarkdownIds(dir);
  const created: ItemDates = (await readItemDates(dir)) ?? new Map();

  return Promise.all(
    ids.map(async (id) => {
      const absolutePath = join(dir, `${id}.md`);
      const [raw, info] = await Promise.all([
        readFile(absolutePath, 'utf8'),
        stat(absolutePath),
      ]);
      return {
        id,
        title: inferTitleFromMarkdown(id, raw),
        createdAt: created.get(id) ?? info.birthtime.toISOString(),
        updatedAt: info.mtime.toISOString(),
      };
    }),
  );
}

export async function readNote(
  projectId: string,
  noteId: string,
): Promise<StandaloneReadNoteResponse> {
  const dir = await projectItemsDir(projectId, 'notes');
  const absolutePath = resolveWorkspacePath(dir, `${noteId}.md`);
  const [content, info, created] = await Promise.all([
    readFile(absolutePath, 'utf8'),
    stat(absolutePath),
    readItemDates(dir),
  ]);
  return {
    meta: {
      id: noteId,
      title: inferTitleFromMarkdown(noteId, content),
      createdAt: created?.get(noteId) ?? info.birthtime.toISOString(),
      updatedAt: info.mtime.toISOString(),
    },
    content,
  };
}

async function saveNoteUnchecked(
  projectId: string,
  title: string,
  content: string,
  noteId?: string,
  options?: {
    preserveId?: boolean;
    /** Runs once the file is in place, before its flush (CAN-4735). */
    onLanded?: (installed: InstalledItemFile) => void;
  },
): Promise<StandaloneNoteMeta> {
  const dir = await projectItemsDir(projectId, 'notes');
  await ensureDir(dir);

  const existingAbsolutePath = noteId ? join(dir, `${noteId}.md`) : undefined;
  const target =
    options?.preserveId && noteId
      ? preservedWorkspaceItemTarget(dir, noteId)
      : await resolveUniquePath(
          dir,
          title || noteId || 'note',
          '.md',
          existingAbsolutePath,
        );

  const createdAt = await installCoworkItem(
    dir,
    target,
    content,
    noteId,
    existingAbsolutePath,
    options?.onLanded,
  );
  const info = await stat(target.absolutePath);
  return {
    id: target.id,
    title: title.trim() || inferTitleFromMarkdown(target.id, content),
    createdAt: createdAt ?? info.birthtime.toISOString(),
    updatedAt: info.mtime.toISOString(),
  };
}

export async function listPrompts(
  projectId: string,
): Promise<StandalonePromptSnippetMeta[]> {
  const dir = await projectItemsDir(projectId, 'prompts');
  const ids = await listMarkdownIds(dir);
  const created: ItemDates = (await readItemDates(dir)) ?? new Map();

  return Promise.all(
    ids.map(async (id) => {
      const absolutePath = join(dir, `${id}.md`);
      const [raw, info] = await Promise.all([
        readFile(absolutePath, 'utf8'),
        stat(absolutePath),
      ]);
      const { frontmatter } = parseFrontmatterAndBody(raw);
      return {
        id,
        title:
          typeof frontmatter.title === 'string' && frontmatter.title.trim()
            ? frontmatter.title.trim()
            : id.replace(/-/g, ' '),
        createdAt: created.get(id) ?? info.birthtime.toISOString(),
        updatedAt: info.mtime.toISOString(),
      };
    }),
  );
}

export async function readPrompt(
  projectId: string,
  promptId: string,
): Promise<StandaloneReadPromptResponse> {
  const dir = await projectItemsDir(projectId, 'prompts');
  const absolutePath = resolveWorkspacePath(dir, `${promptId}.md`);
  const [raw, info, created] = await Promise.all([
    readFile(absolutePath, 'utf8'),
    stat(absolutePath),
    readItemDates(dir),
  ]);
  const { frontmatter, body } = parseFrontmatterAndBody(raw);
  return {
    meta: {
      id: promptId,
      title:
        typeof frontmatter.title === 'string' && frontmatter.title.trim()
          ? frontmatter.title.trim()
          : promptId.replace(/-/g, ' '),
      createdAt: created?.get(promptId) ?? info.birthtime.toISOString(),
      updatedAt: info.mtime.toISOString(),
    },
    content: body,
  };
}

async function savePromptUnchecked(
  projectId: string,
  title: string,
  content: string,
  promptId?: string,
  options?: {
    preserveId?: boolean;
    /** Runs once the file is in place, before its flush (CAN-4735). */
    onLanded?: (installed: InstalledItemFile) => void;
  },
): Promise<StandalonePromptSnippetMeta> {
  const dir = await projectItemsDir(projectId, 'prompts');
  await ensureDir(dir);
  const existingAbsolutePath = promptId
    ? join(dir, `${promptId}.md`)
    : undefined;
  const target =
    options?.preserveId && promptId
      ? preservedWorkspaceItemTarget(dir, promptId)
      : await resolveUniquePath(
          dir,
          title || promptId || 'prompt',
          '.md',
          existingAbsolutePath,
        );

  const raw = `---\ntitle: ${JSON.stringify(title.trim() || target.id)}\ntags: []\n---\n${content}`;
  const createdAt = await installCoworkItem(
    dir,
    target,
    raw,
    promptId,
    existingAbsolutePath,
    options?.onLanded,
  );
  const info = await stat(target.absolutePath);
  return {
    id: target.id,
    title: title.trim() || target.id,
    createdAt: createdAt ?? info.birthtime.toISOString(),
    updatedAt: info.mtime.toISOString(),
  };
}

export async function listAttachments(
  projectId: string,
): Promise<StandaloneAttachmentMeta[]> {
  const dir = await projectItemsDir(projectId, 'attachments');
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = entries
      .filter((entry) => entry.isFile())
      .sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
      );
    return await Promise.all(
      files.map(async (entry) => {
        const filePath = join(dir, entry.name);
        const info = await stat(filePath);
        return {
          id: entry.name,
          filename: entry.name,
          absolutePath: filePath,
          sizeBytes: info.size,
          createdAt: info.birthtime.toISOString(),
        };
      }),
    );
  } catch {
    return [];
  }
}

async function importAttachmentUnchecked(
  projectId: string,
  sourcePath: string,
  locked?: CoworkAttachmentStoreTarget,
): Promise<StandaloneAttachmentMeta> {
  const dir = await projectItemsDir(projectId, 'attachments');
  assertLockedAttachmentDirectory(dir, locked);
  const copied = await copyAttachmentFileToDir(dir, sourcePath);
  return {
    id: copied.filename,
    filename: copied.filename,
    absolutePath: copied.absolutePath,
    sizeBytes: copied.sizeBytes,
    createdAt: copied.createdAt,
  };
}

async function importClipboardAttachmentUnchecked(
  projectId: string,
  item: ClipboardAttachmentData,
  locked?: CoworkAttachmentStoreTarget,
): Promise<StandaloneAttachmentMeta> {
  const dir = await projectItemsDir(projectId, 'attachments');
  assertLockedAttachmentDirectory(dir, locked);
  const copied = await writeClipboardAttachmentToDir(dir, item);
  return {
    id: copied.filename,
    filename: copied.filename,
    absolutePath: copied.absolutePath,
    sizeBytes: copied.sizeBytes,
    createdAt: copied.createdAt,
  };
}

async function deleteAttachmentUnchecked(
  projectId: string,
  relativePath: string,
  locked?: CoworkAttachmentStoreTarget,
): Promise<void> {
  const attachmentsDir = await projectItemsDir(projectId, 'attachments');
  assertLockedAttachmentDirectory(attachmentsDir, locked);
  if (relativePath.trim().length === 0) {
    throw new Error('Invalid attachment filename');
  }
  const absolutePath = resolveWorkspacePath(attachmentsDir, relativePath);
  if (absolutePath === resolve(attachmentsDir)) {
    throw new Error('Invalid attachment filename');
  }
  await rm(absolutePath, { force: true });
}

export async function deleteAttachment(
  projectId: string,
  relativePath: string,
): Promise<void> {
  return isBotProjectId(projectId)
    ? deleteAttachmentUnchecked(projectId, relativePath)
    : withCoworkAttachmentLock(projectId, (locked) =>
        deleteAttachmentUnchecked(projectId, relativePath, locked),
      );
}

/**
 * A Bot's notes, prompts and attachments live in its home (CAN-7410). A
 * custom Bot's write runs the Bot entry guard first (CAN-7448), and again on
 * the item folder before the write, so nothing is written for a Bot that is
 * gone, archived or hidden by Labs, or whose folder holds a link.
 */
async function withBotWrite<T>(
  projectId: string,
  write: () => Promise<T>,
): Promise<T> {
  await guardBotEntry(projectId);
  return write();
}

export async function saveNote(
  ...args: Parameters<typeof saveNoteUnchecked>
): ReturnType<typeof saveNoteUnchecked> {
  if (isBotProjectId(args[0]))
    return withBotWrite(args[0], () => saveNoteUnchecked(...args));
  assertCoworkItemWriteAllowed();
  return withCoworkWrite(args[0], () => saveNoteUnchecked(...args));
}

export async function savePrompt(
  ...args: Parameters<typeof savePromptUnchecked>
): ReturnType<typeof savePromptUnchecked> {
  if (isBotProjectId(args[0]))
    return withBotWrite(args[0], () => savePromptUnchecked(...args));
  assertCoworkItemWriteAllowed();
  return withCoworkWrite(args[0], () => savePromptUnchecked(...args));
}

export async function importAttachment(
  projectId: string,
  sourcePath: string,
): Promise<StandaloneAttachmentMeta> {
  return isBotProjectId(projectId)
    ? withBotWrite(projectId, () =>
        importAttachmentUnchecked(projectId, sourcePath),
      )
    : withCoworkAttachmentLock(projectId, (locked) =>
        withCoworkWrite(projectId, () =>
          importAttachmentUnchecked(projectId, sourcePath, locked),
        ),
      );
}

export async function importClipboardAttachment(
  projectId: string,
  item: ClipboardAttachmentData,
): Promise<StandaloneAttachmentMeta> {
  return isBotProjectId(projectId)
    ? withBotWrite(projectId, () =>
        importClipboardAttachmentUnchecked(projectId, item),
      )
    : withCoworkAttachmentLock(projectId, (locked) =>
        withCoworkWrite(projectId, () =>
          importClipboardAttachmentUnchecked(projectId, item, locked),
        ),
      );
}

export async function copyAttachmentFileToDir(
  ...args: Parameters<typeof copyAttachmentFileToDirUnchecked>
): ReturnType<typeof copyAttachmentFileToDirUnchecked> {
  return withWorkspaceDirectoryWrite(args[0], () =>
    copyAttachmentFileToDirUnchecked(...args),
  );
}

export async function writeClipboardAttachmentToDir(
  ...args: Parameters<typeof writeClipboardAttachmentToDirUnchecked>
): ReturnType<typeof writeClipboardAttachmentToDirUnchecked> {
  return withWorkspaceDirectoryWrite(args[0], () =>
    writeClipboardAttachmentToDirUnchecked(...args),
  );
}
