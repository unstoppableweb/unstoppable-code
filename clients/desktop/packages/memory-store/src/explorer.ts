import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  readdir,
  realpath,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  assertMemoryScopeLockHeld,
  assertMemoryWriteAdmitted,
  isMemoryMarkdownFileName,
  isMemoryPathContained,
  openContainedMemoryFile,
  assertMemoryAccessContained,
  assertMemoryPathContained,
  isBotMemoryScopeDir,
  isMemoryAccessContained,
  MemoryPathNotContainedError,
  renameMemoryEntry,
} from './memory-files';
import { redactMemoryContent } from '@canopy/memory-consolidation/redaction';
import {
  MEMORY_SUMMARY_PROBE_BYTES,
  excerptFromProbeHead,
  titleFromProbeHead,
} from '@canopy/memory-consolidation/memory-summary';
import {
  memoryNoteId,
  memoryNoteIdAt,
  withMemoryNoteId,
  withMemoryNoteScalarFields,
} from './note-identity';
import {
  backfillMemoryScopeBeforeRead,
  recordMemoryEdit,
  withMemoryWriteLock,
} from './edit-coordination';
import type { ParsedMemoryDocument } from './document-parser';

export { excerptFromProbeHead, titleFromProbeHead };
// Re-exported for callers (e.g. the daemon's explorer module) that compose
// this module and need to map scope errors at their boundary.
export { LocalMemoryScopeReadOnlyError } from './scope-manifest';
export {
  LocalMemoryScopeLockTimeoutError,
  LocalMemoryScopeLockCancelledError,
  LocalMemoryScopeLockLostError,
} from './scope-lock';

const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 2_000;
const MAX_TOO_MANY_FILES_TRACKED_ROOTS = 256;
const TOO_MANY_FILES = 'There are too many memory files to browse.';
const tooManyFilesLoggedRoots = new Set<string>();
const FRONT_MATTER = /^\uFEFF?---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/;
const CHANGED_SINCE_OPENED =
  'Memory changed since you opened it. Refresh before saving.';

function fileRevision(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Thrown when a fileKey is structurally invalid or names an un-editable link. */
export class ExcludedMemoryFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExcludedMemoryFileError';
  }
}
/** Thrown when a file exceeds the 512 KiB read or write limit. */
export class MemoryFileTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryFileTooLargeError';
  }
}
/** Thrown when the caller's revision does not match the current file content. */
export class MemoryRevisionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryRevisionConflictError';
  }
}
/** Thrown when the caller attempts to delete a file type that cannot be deleted. */
export class MemoryDeleteNotAllowedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryDeleteNotAllowedError';
  }
}
/** Thrown when a scope contains more files than the Explorer browse limit. */
export class MemoryTooManyFilesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryTooManyFilesError';
  }
}
/** Thrown when an edit request fails semantic validation (empty title, blank body, oversized item text). */
export class MemoryEditInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryEditInvalidError';
  }
}

async function safePath(scopeDir: string, fileKey: string): Promise<string> {
  if (
    typeof fileKey !== 'string' ||
    fileKey.includes('..') ||
    !/^(?:MEMORY\.md|(?:topics|inbox)\/[A-Za-z0-9][A-Za-z0-9._-]*\.md)$/.test(
      fileKey,
    )
  )
    throw new ExcludedMemoryFileError('Invalid memory file.');
  const lexical = resolve(scopeDir, fileKey);
  try {
    await assertMemoryPathContained(scopeDir, lexical);
  } catch (error) {
    if (error instanceof MemoryPathNotContainedError) {
      if (isBotMemoryScopeDir(scopeDir)) throw error;
      await realpath(lexical);
      throw new ExcludedMemoryFileError('Memory links cannot be edited.');
    }
    throw error;
  }
  return lexical;
}

async function readBounded(scopeDir: string, path: string): Promise<string> {
  const handle = await openContainedMemoryFile(scopeDir, path);
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile() || fileStat.size > MAX_FILE_BYTES)
      throw new MemoryFileTooLargeError(
        'This memory file is too large to open.',
      );
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const result = await handle.read(
        buffer,
        length,
        buffer.length - length,
        null,
      );
      if (result.bytesRead === 0) break;
      length += result.bytesRead;
    }
    if (length > MAX_FILE_BYTES)
      throw new MemoryFileTooLargeError(
        'This memory file is too large to open.',
      );
    return buffer.subarray(0, length).toString('utf8');
  } finally {
    await handle.close();
  }
}

type TooManyFilesWarnFn = (scopeDir: string, fileCount: number) => void;

function recordTooManyFilesOnce(
  rootKey: string,
  fileCount: number,
  warn?: TooManyFilesWarnFn,
): void {
  if (tooManyFilesLoggedRoots.has(rootKey)) return;
  if (tooManyFilesLoggedRoots.size >= MAX_TOO_MANY_FILES_TRACKED_ROOTS) {
    const oldest = tooManyFilesLoggedRoots.values().next();
    if (!oldest.done) {
      tooManyFilesLoggedRoots.delete(oldest.value);
    }
  }
  tooManyFilesLoggedRoots.add(rootKey);
  if (warn) {
    warn(rootKey, fileCount);
  } else {
    process.emitWarning(
      'Too many local memory files to browse; further overflows for this scope are not logged until the count drops to the limit',
      {
        code: 'LOCAL_MEMORY_TOO_MANY_FILES',
        detail: JSON.stringify({
          scopeDir: rootKey,
          fileCount,
          maxFiles: MAX_FILES,
        }),
      },
    );
  }
}

async function collectExplorerCandidates(
  scopeDir: string,
  folders: readonly string[],
): Promise<string[]> {
  const candidates = ['MEMORY.md'];
  for (const folder of folders) {
    try {
      await assertMemoryAccessContained(scopeDir, join(scopeDir, folder));
      const entries = await readdir(join(scopeDir, folder), {
        withFileTypes: true,
      });
      candidates.push(
        ...entries
          .filter(
            (entry) => entry.isFile() && isMemoryMarkdownFileName(entry.name),
          )
          .map((entry) => `${folder}/${entry.name}`),
      );
    } catch (error) {
      if (!hasErrorCode(error, 'ENOENT')) throw error;
    }
  }
  return candidates;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

/** Unquotes a front matter scalar written as JSON (`yamlString`) or bare. */
function frontMatterScalar(raw: string): string | undefined {
  const value = raw.trim();
  if (value.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed === 'string' && parsed ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return value || undefined;
}

/** The `source` block an inbox note's front matter records, when present. */
export function sourceFromProbeHead(
  probeHead: string,
): { provider: string; chatId: string } | undefined {
  const lines = probeHead.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return undefined;
  const end = lines.findIndex(
    (line, index) => index > 0 && line.trim() === '---',
  );
  if (end === -1) return undefined;
  let inSource = false;
  let provider: string | undefined;
  let chatId: string | undefined;
  for (const line of lines.slice(1, end)) {
    if (/^\S/.test(line)) {
      inSource = line.trim() === 'source:';
      continue;
    }
    if (!inSource) continue;
    const match = /^\s+(provider|chatId):(.*)$/.exec(line);
    if (match?.[1] === 'provider') provider = frontMatterScalar(match[2]);
    if (match?.[1] === 'chatId') chatId = frontMatterScalar(match[2]);
  }
  return provider && chatId ? { provider, chatId } : undefined;
}

/** The device a synced note was saved on, from its front matter. */
export function deviceLabelFromProbeHead(
  probeHead: string,
): string | undefined {
  const lines = probeHead.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return undefined;
  const end = lines.findIndex(
    (line, index) => index > 0 && line.trim() === '---',
  );
  if (end === -1) return undefined;
  for (const line of lines.slice(1, end)) {
    const match = /^deviceLabel:(.*)$/.exec(line);
    if (match) return frontMatterScalar(match[1]);
  }
  return undefined;
}

/** Reads at most the first 4 KiB of a memory file. */
async function readProbeHead(scopeDir: string, path: string): Promise<string> {
  const handle = await openContainedMemoryFile(scopeDir, path);
  try {
    const buffer = Buffer.alloc(MEMORY_SUMMARY_PROBE_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

export interface MemoryFileSummary {
  fileKey: string;
  kind: 'index' | 'topic' | 'inbox';
  modifiedAt: string;
  sizeBytes: number;
  title?: string;
  excerpt?: string;
  source?: { provider: string; chatId: string };
  deviceLabel?: string;
}

export async function listLocalMemoryFiles(
  scopeDir: string,
  options?: { onTooManyFiles?: TooManyFilesWarnFn },
): Promise<MemoryFileSummary[]> {
  await assertMemoryAccessContained(scopeDir, scopeDir);
  const folders: string[] = [];
  for (const folder of ['topics', 'inbox']) {
    if (await isMemoryPathContained(scopeDir, join(scopeDir, folder)))
      folders.push(folder);
  }
  const rootKey = resolve(scopeDir);
  await backfillMemoryScopeBeforeRead(scopeDir);
  const candidates = await collectExplorerCandidates(scopeDir, folders);
  if (candidates.length > MAX_FILES) {
    recordTooManyFilesOnce(rootKey, candidates.length, options?.onTooManyFiles);
    throw new MemoryTooManyFilesError(TOO_MANY_FILES);
  }
  tooManyFilesLoggedRoots.delete(rootKey);
  const files: MemoryFileSummary[] = [];
  for (const fileKey of candidates.sort()) {
    try {
      const path = await safePath(scopeDir, fileKey);
      const info = await stat(path);
      if (!info.isFile()) continue;
      const head = await readProbeHead(scopeDir, path);
      const inbox = fileKey.startsWith('inbox/');
      const title = titleFromProbeHead(head, { inbox });
      const excerpt = excerptFromProbeHead(head, {
        titled: title !== undefined,
      });
      const source = inbox ? sourceFromProbeHead(head) : undefined;
      const deviceLabel = inbox ? deviceLabelFromProbeHead(head) : undefined;
      files.push({
        fileKey,
        kind:
          fileKey === 'MEMORY.md'
            ? 'index'
            : fileKey.startsWith('topics/')
              ? 'topic'
              : 'inbox',
        modifiedAt: info.mtime.toISOString(),
        sizeBytes: info.size,
        ...(title === undefined ? {} : { title }),
        ...(excerpt === undefined ? {} : { excerpt }),
        ...(source === undefined ? {} : { source }),
        ...(deviceLabel === undefined ? {} : { deviceLabel }),
      });
    } catch (error) {
      if (
        !(error instanceof ExcludedMemoryFileError) &&
        !hasErrorCode(error, 'ENOENT')
      )
        throw error;
    }
  }
  return files;
}

/** The Markdown after a file's front matter and byte order mark. */
function bodyMarkdown(content: string): string {
  return content
    .replace(/^\uFEFF/, '')
    .replace(FRONT_MATTER, '')
    .replace(/^\uFEFF/, '');
}

export async function readLocalMemoryDocument(
  scopeDir: string,
  fileKey: string,
  parseDocument: (
    fileKey: string,
    content: string,
  ) => Promise<ParsedMemoryDocument>,
): Promise<ParsedMemoryDocument & { markdown: string }> {
  await safePath(scopeDir, fileKey);
  await backfillMemoryScopeBeforeRead(scopeDir);
  const content = await readBounded(
    scopeDir,
    await safePath(scopeDir, fileKey),
  );
  return {
    ...(await parseDocument(fileKey, content)),
    markdown: bodyMarkdown(content),
  };
}

/**
 * A note change to queue for sync. Defined here to avoid a circular dep with
 * replica-hooks.ts (which stays in desktop-app). M3 wires the real hooks.
 */
export type LocalMemoryNoteChange =
  | { kind: 'put'; fileKey: string; content: string }
  | {
      kind: 'replace';
      fileKey: string;
      previousContent: string;
      content: string;
    }
  | { kind: 'tombstone'; fileKey: string; content: string };

export interface MemoryReplicaHooks {
  noteFields(scopeDir: string): Readonly<Record<string, string>> | null;
  replicaAccountId(scopeDir: string): string | null;
  queueNoteChange(
    scopeDir: string,
    change: LocalMemoryNoteChange,
  ): Promise<void>;
  settleNoteChanges(scopeDir: string): Promise<void>;
  noteChanged(scopeDir: string): void;
}

/** A writer found its folder no longer a synced replica. */
export class LocalMemoryReplicaUnavailableError extends Error {
  constructor() {
    super('Memory changed since you opened it. Refresh and try again.');
    this.name = 'LocalMemoryReplicaUnavailableError';
  }
}

/**
 * Where an explorer write goes: the folder, and the account whose synced
 * replica it was resolved as (null for device-local memory).
 */
export interface LocalMemoryWriteTarget {
  dir: string;
  accountId: string | null;
  replicaHooks?: MemoryReplicaHooks | null;
  beforeCommit?: () => Promise<void>;
}

function replicaAccountStillSyncing(target: LocalMemoryWriteTarget): boolean {
  if (target.accountId === null) return true;
  const hooks = target.replicaHooks ?? null;
  if (hooks === null) return false;
  return hooks.replicaAccountId(target.dir) === target.accountId;
}

function assertReplicaStillSyncing(target: LocalMemoryWriteTarget): void {
  if (!replicaAccountStillSyncing(target)) {
    throw new LocalMemoryReplicaUnavailableError();
  }
}

function syncedNoteFields(
  target: LocalMemoryWriteTarget,
  fileKey: string,
): Readonly<Record<string, string>> | null {
  if (!fileKey.startsWith('inbox/')) return null;
  return target.replicaHooks?.noteFields(target.dir) ?? null;
}

function asReplacementNote(
  previous: string,
  next: string,
  fields: Readonly<Record<string, string>>,
): string {
  const previousId = memoryNoteId(previous);
  return withMemoryNoteScalarFields(
    withMemoryNoteId(next, memoryNoteIdAt(Date.now())),
    previousId === null ? fields : { ...fields, supersedes: previousId },
  );
}

async function replaceAtRevision(
  target: LocalMemoryWriteTarget,
  request: { fileKey: string; revision: string },
  path: string,
  result: string,
  change?: LocalMemoryNoteChange,
): Promise<void> {
  const scopeDir = target.dir;
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  try {
    if (change !== undefined) {
      await target.replicaHooks?.settleNoteChanges(scopeDir);
    }
    await assertMemoryAccessContained(scopeDir, dirname(temporaryPath));
    await mkdir(dirname(temporaryPath), { recursive: true, mode: 0o700 });
    await assertMemoryAccessContained(scopeDir, temporaryPath);
    await writeFile(temporaryPath, result, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    const assertRevisionCurrent = async (): Promise<void> => {
      if (
        (await safePath(scopeDir, request.fileKey)) !== path ||
        fileRevision(await readBounded(scopeDir, path)) !== request.revision
      )
        throw new MemoryRevisionConflictError(CHANGED_SINCE_OPENED);
    };
    await assertRevisionCurrent();
    assertReplicaStillSyncing(target);
    await target.beforeCommit?.();
    if (change !== undefined) {
      const hooks = target.replicaHooks ?? null;
      if (hooks === null && target.accountId !== null)
        throw new LocalMemoryReplicaUnavailableError();
      if (hooks !== null) await hooks.queueNoteChange(scopeDir, change);
    }
    await recordMemoryEdit(scopeDir);
    // Synced inbox note edits (`change !== undefined`) already persisted their
    // outbox and localDeletes entry above, so retrying after backoff could
    // conflict or lose the lock after queueing; propagate transient rename
    // errors immediately so `settleNoteChanges` finishes or reconciles them
    // durably through `replaceMemoryFileDurablyIfUnchanged`.
    await renameMemoryEntry(scopeDir, temporaryPath, path, {
      ...(change === undefined ? {} : { maxRetries: 0 }),
      beforeAttempt: async (attempt) => {
        await assertMemoryScopeLockHeld();
        if (change === undefined) {
          await assertRevisionCurrent();
          assertReplicaStillSyncing(target);
        }
        if (attempt > 0) await target.beforeCommit?.();
        await assertMemoryAccessContained(scopeDir, temporaryPath);
        await assertMemoryAccessContained(scopeDir, path);
        await assertMemoryWriteAdmitted();
      },
    });
  } finally {
    if (await isMemoryAccessContained(scopeDir, temporaryPath)) {
      await unlink(temporaryPath).catch(() => undefined);
    }
  }
}

function syncedNoteEdit(
  target: LocalMemoryWriteTarget,
  fileKey: string,
  previous: string,
  next: string,
): { result: string; change?: LocalMemoryNoteChange } {
  assertReplicaStillSyncing(target);
  const fields = syncedNoteFields(target, fileKey);
  if (fields === null) return { result: next };
  const result = asReplacementNote(previous, next, fields);
  return {
    result,
    change: {
      kind: 'replace',
      fileKey,
      previousContent: previous,
      content: result,
    },
  };
}

function notifySyncedChange(target: LocalMemoryWriteTarget): void {
  target.replicaHooks?.noteChanged(target.dir);
}

export async function mutateLocalMemoryItem(
  target: LocalMemoryWriteTarget,
  request: {
    fileKey: string;
    itemId: string;
    revision: string;
    text?: string;
  },
  parseDocument: (
    fileKey: string,
    content: string,
  ) => Promise<ParsedMemoryDocument>,
): Promise<ParsedMemoryDocument & { markdown: string }> {
  const scopeDir = target.dir;
  return withMemoryWriteLock(scopeDir, async () => {
    const path = await safePath(scopeDir, request.fileKey);
    const content = await readBounded(scopeDir, path);
    if (fileRevision(content) !== request.revision)
      throw new MemoryRevisionConflictError(CHANGED_SINCE_OPENED);
    const find = (
      items: ParsedMemoryDocument['items'],
    ): ParsedMemoryDocument['items'][number] | undefined => {
      for (const item of items) {
        if (item.id === request.itemId) return item;
        const child = find(item.children);
        if (child) return child;
      }
      return undefined;
    };
    const document = await parseDocument(request.fileKey, content);
    const item = find(document.items);
    if (!item)
      throw new MemoryRevisionConflictError(
        'This memory item no longer exists. Refresh before saving.',
      );
    const [start, end] = item.id.split(':').map(Number);
    let replacement = '';
    if (request.text !== undefined) {
      if (
        typeof request.text !== 'string' ||
        !request.text.trim() ||
        Buffer.byteLength(request.text, 'utf8') > MAX_FILE_BYTES
      )
        throw new MemoryEditInvalidError(
          'Enter a memory item smaller than 512 KiB.',
        );
      replacement = redactMemoryContent(
        request.text.replace(/\r\n?/g, '\n').replace(/\0/g, ''),
      );
      if (content.includes('\r\n'))
        replacement = replacement.replace(/\n/g, '\r\n');
    }
    const edited = content.slice(0, start) + replacement + content.slice(end);
    if (Buffer.byteLength(edited, 'utf8') > MAX_FILE_BYTES)
      throw new MemoryFileTooLargeError(
        'This memory file is too large to save.',
      );
    const { result, change } = syncedNoteEdit(
      target,
      request.fileKey,
      content,
      edited,
    );
    const updatedDocument = await parseDocument(request.fileKey, result);
    await replaceAtRevision(target, request, path, result, change);
    notifySyncedChange(target);
    return { ...updatedDocument, markdown: bodyMarkdown(result) };
  });
}

export async function updateLocalMemoryFile(
  target: LocalMemoryWriteTarget,
  request: {
    fileKey: string;
    revision: string;
    title?: string;
    body: string;
  },
  parseDocument: (
    fileKey: string,
    content: string,
  ) => Promise<ParsedMemoryDocument>,
): Promise<ParsedMemoryDocument & { markdown: string }> {
  const scopeDir = target.dir;
  return withMemoryWriteLock(scopeDir, async () => {
    const path = await safePath(scopeDir, request.fileKey);
    const content = await readBounded(scopeDir, path);
    if (fileRevision(content) !== request.revision)
      throw new MemoryRevisionConflictError(CHANGED_SINCE_OPENED);
    const normalize = (text: string): string =>
      text.replace(/\r\n?/g, '\n').replace(/\0/g, '');
    const title =
      request.title === undefined
        ? undefined
        : normalize(request.title)
            .replace(/\n+/g, ' ')
            .replace(/^[ \t]+|[ \t]+$/g, '');
    const body = normalize(request.body)
      .replace(/^(?:[ \t]*\n)+/, '')
      .replace(/\n+$/, '');
    if (title === '') throw new MemoryEditInvalidError('Add a title.');
    if (!body.trim() && title === undefined)
      throw new MemoryEditInvalidError('Add the memory text.');
    let markdown = redactMemoryContent(
      title === undefined
        ? `${body}\n`
        : body
          ? `# ${title}\n\n${body}\n`
          : `# ${title}\n`,
    );
    const frontMatter = (FRONT_MATTER.exec(content)?.[0] ?? '').replace(
      /^(modified:)[^\r\n]*$/m,
      `$1 ${JSON.stringify(new Date().toISOString())}`,
    );
    const lead = /^(?:[ \t]*\r?\n)*/.exec(bodyMarkdown(content))?.[0] ?? '';
    markdown = `${frontMatter}${normalize(lead)}${markdown}`;
    if (content.includes('\r\n')) markdown = markdown.replace(/\r?\n/g, '\r\n');
    if (Buffer.byteLength(markdown, 'utf8') > MAX_FILE_BYTES)
      throw new MemoryFileTooLargeError(
        'This memory file is too large to save.',
      );
    const bom = content.startsWith('\uFEFF') && !frontMatter ? '\uFEFF' : '';
    const { result, change } = syncedNoteEdit(
      target,
      request.fileKey,
      content,
      `${bom}${markdown}`,
    );
    const updatedDocument = await parseDocument(request.fileKey, result);
    await replaceAtRevision(target, request, path, result, change);
    notifySyncedChange(target);
    return { ...updatedDocument, markdown: bodyMarkdown(result) };
  });
}

function deletableFileKey(fileKey: string): void {
  if (!fileKey.startsWith('topics/') && !fileKey.startsWith('inbox/'))
    throw new MemoryDeleteNotAllowedError(
      'Only topics and notes can be deleted.',
    );
}

export async function deleteLocalMemoryFile(
  target: LocalMemoryWriteTarget,
  request: { fileKey: string; revision: string },
): Promise<void> {
  deletableFileKey(request.fileKey);
  const scopeDir = target.dir;
  return withMemoryWriteLock(scopeDir, async () => {
    const path = await safePath(scopeDir, request.fileKey);
    const synced = syncedNoteFields(target, request.fileKey) !== null;
    if (synced) await target.replicaHooks?.settleNoteChanges(scopeDir);
    const content = await readBounded(scopeDir, path);
    if (fileRevision(content) !== request.revision)
      throw new MemoryRevisionConflictError(
        'Memory changed since you opened it. Refresh before deleting.',
      );
    assertReplicaStillSyncing(target);
    await target.beforeCommit?.();
    if (
      synced &&
      target.replicaHooks !== null &&
      target.replicaHooks !== undefined
    ) {
      await target.replicaHooks.queueNoteChange(scopeDir, {
        kind: 'tombstone',
        fileKey: request.fileKey,
        content,
      });
    }
    await recordMemoryEdit(scopeDir);
    try {
      await assertMemoryScopeLockHeld();
      if (!synced) assertReplicaStillSyncing(target);
      await assertMemoryAccessContained(scopeDir, path);
      await assertMemoryWriteAdmitted();
      await unlink(path);
    } finally {
      notifySyncedChange(target);
    }
  });
}

export const localMemoryExplorerTestExports: {
  reset: () => void;
  isRootInTooManyFilesState: (scopeDir: string) => boolean;
} = {
  reset(): void {
    tooManyFilesLoggedRoots.clear();
  },
  isRootInTooManyFilesState(scopeDir: string): boolean {
    return tooManyFilesLoggedRoots.has(resolve(scopeDir));
  },
};
