import { readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { isMemoryUlid } from '@canopy/protocol/memory-sync';
import { isRecord } from '@canopy/execution-engine/node/lib/type-guards';
import {
  assertMemoryAccessContained,
  assertMemoryPathContained,
  assertMemoryScopeLockHeld,
  isMemoryMarkdownFileName,
  assertMemoryWriteAdmitted,
  readMemoryFileBytes,
  replaceMemoryFileIfUnchanged,
  writeMemoryFileAtomically,
} from '../memory-files';
import type { MemoryImportSourceTool } from '@canopy/memory-consolidation/input-budget';

const IMPORT_STATE_FILENAME = 'import-state.json';
const IMPORT_STATE_VERSION = 1;

export type ImportSkipReason = 'oversize' | 'undrainable' | 'deferred';

export interface ImportStateStagedEntry {
  fileHash: string;
  importedAt: string;
  checkedAt?: string;
  stagedAs: string;
  repo?: string;
  workspaceId?: string;
  modified?: string;
  consolidatedAt?: string;
  sourceTool?: MemoryImportSourceTool;
  noteId?: string;
  retiredAt?: string;
}

export interface ImportStateSkipEntry {
  checkedAt: string;
  skipReason: ImportSkipReason;
}

export type ImportStateEntry = ImportStateStagedEntry | ImportStateSkipEntry;

export interface ImportState {
  version: 1;
  sources: Record<string, ImportStateEntry>;
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isImportStateStagedEntry(
  value: unknown,
): value is ImportStateStagedEntry {
  return (
    isRecord(value) &&
    typeof value.fileHash === 'string' &&
    /^[a-f0-9]{64}$/.test(value.fileHash) &&
    isTimestamp(value.importedAt) &&
    (value.checkedAt === undefined || isTimestamp(value.checkedAt)) &&
    typeof value.stagedAs === 'string' &&
    /^imported\/[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(value.stagedAs) &&
    (value.repo === undefined || typeof value.repo === 'string') &&
    (value.workspaceId === undefined ||
      typeof value.workspaceId === 'string') &&
    (value.modified === undefined || typeof value.modified === 'string') &&
    (value.consolidatedAt === undefined || isTimestamp(value.consolidatedAt)) &&
    (value.sourceTool === undefined ||
      value.sourceTool === 'claude-code' ||
      value.sourceTool === 'codex') &&
    (value.noteId === undefined || isMemoryUlid(value.noteId)) &&
    (value.retiredAt === undefined || isTimestamp(value.retiredAt))
  );
}

export function isLiveImportEntry(
  entry: ImportStateEntry,
): entry is ImportStateStagedEntry {
  return 'stagedAs' in entry && entry.retiredAt === undefined;
}

function isImportStateSkipEntry(value: unknown): value is ImportStateSkipEntry {
  return (
    isRecord(value) &&
    isTimestamp(value.checkedAt) &&
    (value.skipReason === 'oversize' ||
      value.skipReason === 'undrainable' ||
      value.skipReason === 'deferred') &&
    value.fileHash === undefined &&
    value.importedAt === undefined &&
    value.stagedAs === undefined
  );
}

function isImportStateEntry(value: unknown): value is ImportStateEntry {
  return isImportStateStagedEntry(value) || isImportStateSkipEntry(value);
}

function parseImportState(value: unknown): ImportState | null {
  if (
    !isRecord(value) ||
    value.version !== IMPORT_STATE_VERSION ||
    !isRecord(value.sources)
  ) {
    return null;
  }
  const sources: Record<string, ImportStateEntry> = {};
  for (const [sourcePath, entry] of Object.entries(value.sources)) {
    if (!isImportStateEntry(entry)) {
      return null;
    }
    sources[sourcePath] = entry;
  }
  return { version: 1, sources };
}

export function emptyImportState(): ImportState {
  return { version: 1, sources: {} };
}

async function quarantineInvalidImportState(scopeDir: string): Promise<void> {
  const filePath = join(scopeDir, IMPORT_STATE_FILENAME);
  const quarantinePath = `${filePath}.corrupt`;
  await assertMemoryAccessContained(scopeDir, filePath);
  await assertMemoryAccessContained(scopeDir, quarantinePath);
  await assertMemoryScopeLockHeld();
  await assertMemoryWriteAdmitted();
  await rename(filePath, quarantinePath).catch(() => undefined);
  process.emitWarning(
    'Invalid local memory import ledger; quarantined corrupt state when possible',
    { code: 'LOCAL_MEMORY_IMPORT_LEDGER_QUARANTINED' },
  );
}

export type ImportStateInspection =
  | { kind: 'missing' }
  | { kind: 'invalid'; raw: string }
  | { kind: 'present'; state: ImportState; raw: string };

export async function inspectImportState(
  scopeDir: string,
): Promise<ImportStateInspection> {
  const bytes = await readMemoryFileBytes(
    join(scopeDir, IMPORT_STATE_FILENAME),
    scopeDir,
  );
  if (bytes === null) return { kind: 'missing' };
  const raw = bytes.toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'invalid', raw };
  }
  const state = parseImportState(parsed);
  return state === null
    ? { kind: 'invalid', raw }
    : { kind: 'present', state, raw };
}

function serializeImportState(state: ImportState): string {
  return `${JSON.stringify(state, null, 2)}\n`;
}

export async function replaceImportState(
  scopeDir: string,
  expected: string,
  next: ImportState | string,
): Promise<string> {
  const path = join(scopeDir, IMPORT_STATE_FILENAME);
  const expectedBytes = Buffer.from(expected);
  const raw = typeof next === 'string' ? next : serializeImportState(next);
  const replaced = await replaceMemoryFileIfUnchanged(
    scopeDir,
    path,
    raw,
    async () => {
      await assertMemoryPathContained(scopeDir, path);
      const current = await readMemoryFileBytes(path, scopeDir);
      return current?.equals(expectedBytes) === true;
    },
  );
  if (!replaced) throw new Error('The import ledger changed during the write.');
  return raw;
}

export async function readImportState(scopeDir: string): Promise<ImportState> {
  const inspection = await inspectImportState(scopeDir);
  if (inspection.kind === 'missing') return emptyImportState();
  if (inspection.kind === 'invalid') {
    await quarantineInvalidImportState(scopeDir);
    return emptyImportState();
  }
  return inspection.state;
}

export async function recoverInvalidImportState(
  scopeDir: string,
): Promise<void> {
  if ((await inspectImportState(scopeDir)).kind === 'invalid') {
    await quarantineInvalidImportState(scopeDir);
  }
}

export async function writeImportState(
  scopeDir: string,
  state: ImportState,
): Promise<void> {
  await writeMemoryFileAtomically(
    scopeDir,
    join(scopeDir, IMPORT_STATE_FILENAME),
    serializeImportState(state),
  );
}

export async function stampImportsConsolidated(
  scopeDir: string,
  stagedFiles: string[],
  consolidatedAt: string,
): Promise<void> {
  if (stagedFiles.length === 0) {
    return;
  }
  const stagedSet = new Set(stagedFiles);
  const state = await readImportState(scopeDir);
  let changed = false;
  for (const [sourcePath, entry] of Object.entries(state.sources)) {
    if (!isLiveImportEntry(entry) || !stagedSet.has(entry.stagedAs)) {
      continue;
    }
    state.sources[sourcePath] = { ...entry, consolidatedAt };
    changed = true;
  }
  if (changed) {
    await writeImportState(scopeDir, state);
  }
}

export async function stampImportNotesConsolidated(
  scopeDir: string,
  noteIds: ReadonlySet<string>,
  consolidatedAt: string,
): Promise<void> {
  if (noteIds.size === 0) return;
  const state = await readImportState(scopeDir);
  let changed = false;
  for (const [sourcePath, entry] of Object.entries(state.sources)) {
    if (
      !isLiveImportEntry(entry) ||
      entry.consolidatedAt !== undefined ||
      entry.noteId === undefined ||
      !noteIds.has(entry.noteId)
    ) {
      continue;
    }
    state.sources[sourcePath] = { ...entry, consolidatedAt };
    changed = true;
  }
  if (changed) {
    await writeImportState(scopeDir, state);
  }
}

export async function retireImportNotes(
  scopeDir: string,
  noteIds: ReadonlySet<string>,
  retiredAt: string,
): Promise<void> {
  if (noteIds.size === 0) return;
  const state = await readImportState(scopeDir);
  let changed = false;
  for (const [sourcePath, entry] of Object.entries(state.sources)) {
    if (
      !isLiveImportEntry(entry) ||
      entry.noteId === undefined ||
      !noteIds.has(entry.noteId)
    ) {
      continue;
    }
    state.sources[sourcePath] = { ...entry, retiredAt };
    changed = true;
  }
  if (changed) {
    await writeImportState(scopeDir, state);
  }
}

export async function scopeHasPendingStagedImports(
  scopeDir: string,
): Promise<boolean> {
  try {
    const inspection = await inspectImportState(scopeDir);
    if (
      inspection.kind === 'present' &&
      Object.values(inspection.state.sources).some(
        (entry) =>
          isLiveImportEntry(entry) && entry.consolidatedAt === undefined,
      )
    ) {
      return true;
    }
  } catch {}
  try {
    const directory = join(scopeDir, 'imported');
    await assertMemoryAccessContained(scopeDir, directory);
    const entries = await readdir(directory, { withFileTypes: true });
    return entries.some(
      (entry) => entry.isFile() && isMemoryMarkdownFileName(entry.name),
    );
  } catch {
    return false;
  }
}
