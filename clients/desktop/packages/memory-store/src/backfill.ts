import type { Stats } from 'node:fs';
import { lstat, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  isMemoryNoteFileKey,
  memoryUlidTime,
} from '@canopy/protocol/memory-sync';
import {
  inspectImportState,
  replaceImportState,
} from '@canopy/memory-store/import/ledger';
import {
  assertMemoryPathContained,
  assertMemoryScopeLockHeld,
  assertMemoryWriteAdmitted,
  isMemoryMarkdownFileName,
  isMemoryPathContained,
  isNodeError,
  MemoryPathNotContainedError,
  moveWithoutReplacing,
  readMemoryFileBytes,
  readMemoryText,
  replaceMemoryFileIfUnchanged,
  type MemoryFileTimes,
  assertMemoryAccessContained,
} from '@canopy/memory-store/memory-files';
import {
  memoryNoteCreatedMs,
  memoryNoteFileName,
  memoryNoteId,
  memoryNoteIdAt,
  withMemoryNoteId,
} from '@canopy/memory-store/note-identity';

const NOTE_FOLDERS = [
  { path: 'inbox', key: 'inbox', renames: true },
  {
    path: join('inbox', '.consolidated'),
    key: 'inbox/.consolidated',
    renames: false,
  },
] as const;
const MAX_RENAME_ATTEMPTS = 100;

export interface MemoryScopeBackfillResult {
  complete: boolean;
  notesIdentified: number;
  notesRenamed: number;
  importsIdentified: number;
}

async function listNoteFiles(
  scopeDir: string,
  directory: string,
): Promise<string[]> {
  await assertMemoryAccessContained(scopeDir, directory);
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && isMemoryMarkdownFileName(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return [];
    throw error;
  }
}

type TakenName = 'source-moved' | 'replace-with-source' | 'another-note';

async function classifyTakenName(
  scopeDir: string,
  source: string,
  target: string,
  noteId: string,
): Promise<TakenName> {
  await assertMemoryAccessContained(scopeDir, source);
  await assertMemoryAccessContained(scopeDir, target);
  const [sourceInfo, targetInfo] = await Promise.all([
    lstat(source, { bigint: true }),
    lstat(target, { bigint: true }),
  ]);
  if (!sourceInfo.isFile() || !targetInfo.isFile()) return 'another-note';
  if (sourceInfo.dev === targetInfo.dev && sourceInfo.ino === targetInfo.ino) {
    return 'source-moved';
  }
  const [sourceBytes, targetBytes] = await Promise.all([
    readMemoryFileBytes(source, scopeDir),
    readMemoryFileBytes(target, scopeDir),
  ]);
  if (sourceBytes === null || targetBytes === null) return 'another-note';
  if (targetBytes.equals(sourceBytes)) return 'source-moved';
  if (
    targetBytes.length < sourceBytes.length &&
    sourceBytes.subarray(0, targetBytes.length).equals(targetBytes)
  ) {
    return 'replace-with-source';
  }
  if (memoryNoteId(targetBytes.toString('utf8')) !== noteId) {
    return 'another-note';
  }
  return sourceInfo.mtimeNs >= targetInfo.mtimeNs
    ? 'replace-with-source'
    : 'source-moved';
}

async function renameNote(
  scopeDir: string,
  directory: string,
  from: string,
  name: string,
  noteId: string,
  times: MemoryFileTimes,
): Promise<void> {
  const source = join(directory, from);
  const stem = name.slice(0, -'.md'.length);
  for (let attempt = 1; attempt <= MAX_RENAME_ATTEMPTS; attempt += 1) {
    const target = join(
      directory,
      attempt === 1 ? name : `${stem}-${attempt}.md`,
    );
    try {
      await moveWithoutReplacing(scopeDir, source, target, { times });
      return;
    } catch (error) {
      if (!isNodeError(error, 'EEXIST')) throw error;
    }
    const taken = await classifyTakenName(scopeDir, source, target, noteId);
    if (taken === 'another-note') continue;
    if (taken === 'replace-with-source') {
      const [sourceBytes, targetBytes] = await Promise.all([
        readMemoryFileBytes(source, scopeDir),
        readMemoryFileBytes(target, scopeDir),
      ]);
      if (sourceBytes === null || targetBytes === null) {
        throw new Error(
          `Memory note ${from} changed while repairing ${target}`,
        );
      }
      const replaced = await replaceMemoryFileIfUnchanged(
        scopeDir,
        target,
        sourceBytes,
        async () => {
          const [currentSource, currentTarget] = await Promise.all([
            readMemoryFileBytes(source, scopeDir),
            readMemoryFileBytes(target, scopeDir),
          ]);
          return (
            currentSource !== null &&
            currentTarget !== null &&
            currentSource.equals(sourceBytes) &&
            currentTarget.equals(targetBytes)
          );
        },
        times,
      );
      if (!replaced) {
        throw new Error(
          `Memory note ${from} changed while repairing ${target}`,
        );
      }
      const remaining = await readMemoryFileBytes(source, scopeDir);
      if (remaining === null) return;
      if (!remaining.equals(sourceBytes)) {
        throw new Error(`Memory note ${from} changed while retiring source`);
      }
    }
    await assertMemoryPathContained(scopeDir, source);
    await assertMemoryScopeLockHeld();
    await assertMemoryWriteAdmitted();
    await unlink(source);
    return;
  }
  throw new Error(`No free name for memory note ${from}`);
}

function needsRename(name: string, renames: boolean): boolean {
  return renames && !isMemoryNoteFileKey(`inbox/${name}`, 'inbox');
}

interface NoteOutcome {
  identified: boolean;
  renamed: boolean;
  incomplete?: boolean;
}

const UNCHANGED: NoteOutcome = { identified: false, renamed: false };

async function readNote(
  scopeDir: string,
  path: string,
): Promise<{ content: string; info: Stats } | null> {
  await assertMemoryAccessContained(scopeDir, path);
  const info = await lstat(path);
  if (!info.isFile()) return null;
  const bytes = await readMemoryFileBytes(path, scopeDir);
  if (bytes === null) return null;
  const content = bytes.toString('utf8');
  return Buffer.from(content, 'utf8').equals(bytes) ? { content, info } : null;
}

async function backfillNote(
  scopeDir: string,
  directory: string,
  name: string,
  renames: boolean,
): Promise<NoteOutcome> {
  const path = join(directory, name);
  await assertMemoryPathContained(scopeDir, directory);
  const note = await readNote(scopeDir, path);
  if (note === null) return UNCHANGED;
  const { content, info } = note;
  const times = { atime: info.atime, mtime: info.mtime };
  let noteId = memoryNoteId(content);
  const createdMs =
    memoryNoteCreatedMs(content) ??
    (noteId === null ? null : memoryUlidTime(noteId)) ??
    info.mtimeMs;
  const identified = noteId === null;
  if (noteId === null) {
    noteId = memoryNoteIdAt(createdMs);
    const expectedBytes = Buffer.from(content, 'utf8');
    const identifiedWritten = await replaceMemoryFileIfUnchanged(
      scopeDir,
      path,
      withMemoryNoteId(content, noteId),
      async () =>
        (await readMemoryFileBytes(path, scopeDir))?.equals(expectedBytes) ===
        true,
      times,
    );
    if (!identifiedWritten) {
      return { identified: false, renamed: false, incomplete: true };
    }
  }
  const renamed = needsRename(name, renames);
  if (renamed) {
    await renameNote(
      scopeDir,
      directory,
      name,
      memoryNoteFileName(createdMs, name.slice(0, -'.md'.length), noteId),
      noteId,
      times,
    );
  }
  return { identified, renamed };
}

async function backfillImportLedger(scopeDir: string): Promise<number> {
  const inspection = await inspectImportState(scopeDir);
  if (inspection.kind !== 'present') return 0;
  const { state } = inspection;
  let identified = 0;
  for (const [sourcePath, entry] of Object.entries(state.sources)) {
    if (!('stagedAs' in entry) || entry.noteId !== undefined) continue;
    state.sources[sourcePath] = {
      ...entry,
      noteId: memoryNoteIdAt(Date.parse(entry.importedAt)),
    };
    identified += 1;
  }
  if (identified > 0) await replaceImportState(scopeDir, inspection.raw, state);
  return identified;
}

async function backfillFolder(
  scopeDir: string,
  directory: string,
  renames: boolean,
  result: MemoryScopeBackfillResult,
): Promise<void> {
  const names = await listNoteFiles(scopeDir, directory);
  const ordered = [
    ...names.filter((name) => needsRename(name, renames)),
    ...names.filter((name) => !needsRename(name, renames)),
  ];
  for (const name of ordered) {
    try {
      const outcome = await backfillNote(scopeDir, directory, name, renames);
      if (outcome.identified) result.notesIdentified += 1;
      if (outcome.renamed) result.notesRenamed += 1;
      if (outcome.incomplete) result.complete = false;
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) continue;
      result.complete = false;
      if (error instanceof MemoryPathNotContainedError) {
        warnLinkSkipped(error);
      } else {
        warnBackfillFailure(name, error);
      }
    }
  }
}

const warnedLinks = new Set<string>();

function warnLinkSkipped(error: MemoryPathNotContainedError): void {
  if (warnedLinks.has(error.linkedPath)) return;
  warnedLinks.add(error.linkedPath);
  process.emitWarning(
    `Skipped memory notes behind ${error.linkedPath}: links are not followed`,
    { code: 'LOCAL_MEMORY_LINK_SKIPPED' },
  );
}

async function folderIsContained(
  scopeDir: string,
  directory: string,
): Promise<boolean> {
  try {
    await assertMemoryPathContained(scopeDir, directory);
    return true;
  } catch (error) {
    if (!(error instanceof MemoryPathNotContainedError)) throw error;
    warnLinkSkipped(error);
    return false;
  }
}

function warnBackfillFailure(subject: string, error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error);
  process.emitWarning(
    `Could not give ${subject} a memory note ID yet: ${reason}`,
    { code: 'LOCAL_MEMORY_BACKFILL_INCOMPLETE' },
  );
}

export async function backfillMemoryScope(
  scopeDir: string,
  phase: 'full' | 'inbox-only' = 'full',
): Promise<MemoryScopeBackfillResult> {
  const result: MemoryScopeBackfillResult = {
    complete: true,
    notesIdentified: 0,
    notesRenamed: 0,
    importsIdentified: 0,
  };
  for (const folder of NOTE_FOLDERS) {
    const directory = join(scopeDir, folder.path);
    try {
      if (!(await folderIsContained(scopeDir, directory))) continue;
      await backfillFolder(scopeDir, directory, folder.renames, result);
    } catch (error) {
      result.complete = false;
      warnBackfillFailure(folder.path, error);
    }
  }
  if (phase === 'inbox-only') return { ...result, complete: false };
  try {
    result.importsIdentified = await backfillImportLedger(scopeDir);
  } catch (error) {
    result.complete = false;
    warnBackfillFailure('staged imports', error);
  }
  if (result.complete) await warnDuplicateNoteIds(scopeDir);
  return result;
}

interface DuplicateMemoryNoteId {
  id: string;
  fileKeys: string[];
}

export async function findDuplicateMemoryNoteIds(
  scopeDir: string,
): Promise<DuplicateMemoryNoteId[]> {
  const owners = new Map<string, string[]>();
  const own = (id: string, fileKey: string): void => {
    owners.set(id, [...(owners.get(id) ?? []), fileKey]);
  };
  for (const folder of NOTE_FOLDERS) {
    const directory = join(scopeDir, folder.path);
    if (!(await isMemoryPathContained(scopeDir, directory))) continue;
    for (const name of await listNoteFiles(scopeDir, directory)) {
      const content =
        (await readMemoryText(join(directory, name), scopeDir).catch(
          () => null,
        )) ?? '';
      const id = memoryNoteId(content);
      if (id !== null) own(id, `${folder.key}/${name}`);
    }
  }
  const ledger = await inspectImportState(scopeDir);
  if (ledger.kind === 'present') {
    for (const entry of Object.values(ledger.state.sources)) {
      if ('stagedAs' in entry && entry.noteId !== undefined) {
        own(entry.noteId, entry.stagedAs);
      }
    }
  }
  return Array.from(owners)
    .filter(([, fileKeys]) => fileKeys.length > 1)
    .map(([id, fileKeys]) => ({ id, fileKeys }));
}

async function warnDuplicateNoteIds(scopeDir: string): Promise<void> {
  try {
    const duplicates = await findDuplicateMemoryNoteIds(scopeDir);
    if (duplicates.length === 0) return;
    process.emitWarning(
      `${duplicates.length} memory note IDs are each in more than one file`,
      { code: 'LOCAL_MEMORY_NOTE_ID_DUPLICATED' },
    );
  } catch {}
}
