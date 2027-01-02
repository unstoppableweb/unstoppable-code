import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  emptyImportState,
  isLiveImportEntry,
  inspectImportState,
  type ImportState,
  type ImportStateStagedEntry,
} from '../import/ledger';
import {
  assertMemoryAccessContained,
  isMemoryMarkdownFileName,
} from '../memory-files';

export interface PendingImport {
  fileKey: string;
  filename: string;
  originalPath: string;
  entry: ImportStateStagedEntry;
}

export interface PendingSources {
  inboxFiles: string[];
  imports: PendingImport[];
  unusableImports: string[];
  ledgerUnreadable: boolean;
}

function isNodeError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

async function listMarkdownFiles(
  scopeDir: string,
  directory: string,
): Promise<string[]> {
  try {
    await assertMemoryAccessContained(scopeDir, directory);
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

export function listPendingInboxNotes(scopeDir: string): Promise<string[]> {
  return listMarkdownFiles(scopeDir, join(scopeDir, 'inbox'));
}

async function readLedger(scopeDir: string): Promise<ImportState | null> {
  try {
    const inspection = await inspectImportState(scopeDir);
    if (inspection.kind === 'missing') return emptyImportState();
    return inspection.kind === 'present' ? inspection.state : null;
  } catch {
    return null;
  }
}

export async function listPendingSources(
  scopeDir: string,
): Promise<PendingSources> {
  const [inboxFiles, stagedNames] = await Promise.all([
    listPendingInboxNotes(scopeDir),
    listMarkdownFiles(scopeDir, join(scopeDir, 'imported')),
  ]);
  if (stagedNames.length === 0) {
    return {
      inboxFiles,
      imports: [],
      unusableImports: [],
      ledgerUnreadable: false,
    };
  }
  const ledger = await readLedger(scopeDir);
  if (ledger === null) {
    return {
      inboxFiles,
      imports: [],
      unusableImports: stagedNames,
      ledgerUnreadable: true,
    };
  }
  const sourcesByStagedPath = new Map<
    string,
    { originalPath: string; entry: ImportStateStagedEntry }
  >();
  for (const [originalPath, entry] of Object.entries(ledger.sources)) {
    if (isLiveImportEntry(entry)) {
      sourcesByStagedPath.set(entry.stagedAs, { originalPath, entry });
    }
  }
  const imports: PendingImport[] = [];
  const unusableImports: string[] = [];
  for (const filename of stagedNames) {
    const fileKey = `imported/${filename}`;
    const source = sourcesByStagedPath.get(fileKey);
    if (source) imports.push({ fileKey, filename, ...source });
    else unusableImports.push(filename);
  }
  return { inboxFiles, imports, unusableImports, ledgerUnreadable: false };
}
