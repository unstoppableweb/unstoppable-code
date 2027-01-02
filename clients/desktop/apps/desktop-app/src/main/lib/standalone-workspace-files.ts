import { AsyncLocalStorage } from 'node:async_hooks';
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
  coworkWorkspaceRootDirFor,
  getBotHomeDirForProjectId,
  getCoworkWorkspaceRootDir,
  getDataDir,
} from './paths';
import { createDirectoryDurably } from './atomic-file';
import { createWorkspaceItemStoreLocks } from '@canopy/core-runtime/node/workspace/workspace-note-items';
import { installItemFile } from './item-file-install';
import { logMainProcessWarn } from './main-process-logging';
import { isRecord } from './type-guards';
import { getCoworkManagedSubdir } from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import { isPathInside } from './path-safety';
import {
  isSafeAttachmentLeaf,
  statAttachmentPath,
} from './chat-draft-attachment-files';
import { parseFrontmatterAndBody } from './frontmatter';

export interface ResolvedCoworkWorkspaceOverride {
  readonly requestedId: string;
  readonly workspaceId: string;
  readonly externalRoot: string | null;
}

const resolvedCoworkWorkspaceOverride =
  new AsyncLocalStorage<ResolvedCoworkWorkspaceOverride>();

export function runWithResolvedCoworkWorkspaceOverride<Result>(
  override: ResolvedCoworkWorkspaceOverride,
  operation: () => Promise<Result>,
): Promise<Result> {
  return resolvedCoworkWorkspaceOverride.run(override, operation);
}

export function getResolvedCoworkWorkspaceOverride(
  projectId: string,
): ResolvedCoworkWorkspaceOverride | null {
  const override = resolvedCoworkWorkspaceOverride.getStore();
  return override?.requestedId === projectId ? override : null;
}

function getProjectHomeDir(projectId: string): string {
  if (isBotProjectId(projectId)) {
    return getBotHomeDirForProjectId(projectId);
  }
  const override = getResolvedCoworkWorkspaceOverride(projectId);
  if (override !== null) {
    return coworkWorkspaceRootDirFor(
      override.workspaceId,
      override.externalRoot ?? undefined,
    );
  }
  return getCoworkWorkspaceRootDir(resolveCoworkWorkspaceId(projectId));
}

async function projectItemsDir(
  projectId: string,
  kind: 'notes' | 'prompts' | 'attachments',
): Promise<string> {
  const dir = getCoworkManagedSubdir(getProjectHomeDir(projectId), kind);
  await guardBotEntry(projectId, [dir]);
  return dir;
}

function inferTitleFromMarkdown(id: string, content: string): string {
  const heading = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return heading || id.replace(/-/g, ' ');
}

async function ensureDir(path: string): Promise<void> {
  await ensureWorkspaceWriteDirectory(path);
  const dataRoot = getDataDir();
  if (isPathInside(dataRoot, path))
    await createDirectoryDurably(path, { dataRoot });
}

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

function itemDatesFile(dir: string): string {
  return join(dirname(dir), `.${basename(dir)}-dates.json`);
}

const withItemDatesLock = createWorkspaceItemStoreLocks();

type ItemDates = Map<string, string>;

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
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.items))
    return null;
  const dates: ItemDates = new Map();
  for (const [id, entry] of Object.entries(parsed.items)) {
    const createdAt = isRecord(entry) ? isoTime(entry.createdAt) : undefined;
    if (createdAt) dates.set(id, createdAt);
  }
  return dates;
}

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

export async function forgetItemDate(dir: string, id: string): Promise<void> {
  await withItemDatesLock(itemDatesFile(dir), async () => {
    await recordItemDates(dir, await readItemDates(dir).catch(() => null), [
      [id, undefined],
    ]);
  });
}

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
  if (replacedExists && renamedFrom === undefined)
    await access(target.absolutePath, fsConstants.W_OK);
  let recordFailed = !(await recordItemDates(dir, dates, [
    [target.id, createdAt],
  ]));
  const install = { landed: false };
  try {
    await installItemFile(target.absolutePath, data, 'default', () => {
      install.landed = true;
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
  return (await readItemDates(dir))?.get(target.id);
}

const PORTABLE_FILENAME_MAX_BYTES = 255;

export function truncateToUtf8Bytes(value: string, maxBytes: number): string {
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
    } catch {}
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
): Promise<StandaloneNoteMeta> {
  const dir = await projectItemsDir(projectId, 'notes');
  await ensureDir(dir);

  const existingAbsolutePath = noteId ? join(dir, `${noteId}.md`) : undefined;
  const target = await resolveUniquePath(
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
): Promise<StandalonePromptSnippetMeta> {
  const dir = await projectItemsDir(projectId, 'prompts');
  await ensureDir(dir);
  const existingAbsolutePath = promptId
    ? join(dir, `${promptId}.md`)
    : undefined;
  const target = await resolveUniquePath(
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
): Promise<StandaloneAttachmentMeta> {
  const dir = await projectItemsDir(projectId, 'attachments');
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
): Promise<StandaloneAttachmentMeta> {
  const dir = await projectItemsDir(projectId, 'attachments');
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
): Promise<void> {
  const attachmentsDir = await projectItemsDir(projectId, 'attachments');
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
  if (!isBotProjectId(projectId)) {
    throw new Error('Cowork attachments are served by the background service.');
  }
  return deleteAttachmentUnchecked(projectId, relativePath);
}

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
  if (!isBotProjectId(projectId)) {
    throw new Error('Cowork attachments are served by the background service.');
  }
  return withBotWrite(projectId, () =>
    importAttachmentUnchecked(projectId, sourcePath),
  );
}

export async function importClipboardAttachment(
  projectId: string,
  item: ClipboardAttachmentData,
): Promise<StandaloneAttachmentMeta> {
  if (!isBotProjectId(projectId)) {
    throw new Error('Cowork attachments are served by the background service.');
  }
  return withBotWrite(projectId, () =>
    importClipboardAttachmentUnchecked(projectId, item),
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
