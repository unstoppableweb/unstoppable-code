import { createHash } from 'node:crypto';
import { readFile, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { MemoryImportSourceTool } from '@canopy/memory-consolidation/input-budget';
import { withMemoryWriteLock } from '../edit-coordination';
import {
  assertMemoryPathContained,
  assertMemoryScopeLockHeld,
} from '../memory-files';
import {
  errorMessage,
  importDestination,
  isNodeError,
  isWorkspaceOptions,
  resolveTargetScopeDir,
  stagedImportEntry,
  stagedImportFitsBudget,
  type LocalMemoryImportHomes,
  type LocalMemoryImportPorts,
} from './destination';
import {
  isLiveImportEntry,
  readImportState,
  writeImportState,
  type ImportSkipReason,
  type ImportState,
  type ImportStateEntry,
  type ImportStateStagedEntry,
} from './ledger';
import {
  routeClaudeMemoryContent,
  routeCodexMemoryContent,
  type RoutedMemoryContent,
} from './routing';
import {
  discoverLocalMemoryImportFiles,
  type LocalMemoryImportDiscovery,
  type LocalMemoryImportDiscoveredFile,
} from './sources';
import {
  prepareStagedMemoryContent,
  stagedFilenameForSource,
  stageImportedMemory,
} from './staging';

/*
 * CAN-9905: the external memory importer (moved from Electron main's
 * memory/local/import/import-runner.ts). core-daemon is its only caller:
 * the process that stages imports. Policy and scope folders come through
 * `ports`, the tool homes through `homes`.
 */

export const LOCAL_MEMORY_IMPORT_SOURCE_BUDGET_BYTES = 256 * 1024;
export const CLAUDE_IMPORT_SOURCE_BUDGET_BYTES =
  LOCAL_MEMORY_IMPORT_SOURCE_BUDGET_BYTES;

interface ClaudeMemoryImportBaseOptions {
  ports: LocalMemoryImportPorts;
  homes: LocalMemoryImportHomes;
  repoPath: string;
  repoId?: string;
  scopeFilter?: 'user' | 'workspace';
  checkedAt?: string;
  sourcePaths?: readonly string[];
}

export interface ClaudeMemoryWorkspaceImportOptions extends ClaudeMemoryImportBaseOptions {
  workspaceId: string;
  worktreeId?: string;
  userScope?: never;
}

export interface ClaudeMemoryUserImportOptions extends ClaudeMemoryImportBaseOptions {
  userScope: true;
  /** Origin project for queued per-project user imports; omit for global sources. */
  workspaceId?: string;
  worktreeId?: never;
}

export type ClaudeMemoryImportOptions =
  | ClaudeMemoryWorkspaceImportOptions
  | ClaudeMemoryUserImportOptions;

export interface CodexMemoryImportOptions {
  ports: LocalMemoryImportPorts;
  homes: LocalMemoryImportHomes;
  userScope: true;
  checkedAt?: string;
  sourcePaths?: readonly string[];
}

export interface ClaudeMemoryImportResult {
  staged: number;
  skippedUnchanged: number;
  skippedOversize: number;
  oversizePaths: string[];
  skippedUndrainable: number;
  deferred: number;
  errors: string[];
}
interface PendingImport {
  source: LocalMemoryImportDiscoveredFile;
  scopeDir: string;
  stagedContent: string;
  modified: string;
  fileHash: string;
  state: ImportState;
}

type LocalMemoryImportOptions =
  | ClaudeMemoryImportOptions
  | CodexMemoryImportOptions;

interface LocalMemoryImportProvider {
  sourceTool: MemoryImportSourceTool;
  displayName: string;
  discover: () => Promise<LocalMemoryImportDiscovery>;
  route: (raw: string, fileMtime: Date) => RoutedMemoryContent;
}

/**
 * Stages one source and records it in the ledger as it is now, in one
 * critical section. When another run already staged these bytes under this
 * name, its entry, note ID included, stays and nothing is staged again.
 * Callers hold the scope's write lock.
 */
async function stageAndRecordImport(options: {
  scopeDir: string;
  source: LocalMemoryImportDiscoveredFile;
  stagedFilename: string;
  fileHash: string;
  content: string;
  entry: (stagedAs: string) => ImportStateStagedEntry;
}): Promise<{ entry: ImportStateStagedEntry; staged: boolean }> {
  const { scopeDir, source, fileHash } = options;
  const ledger = await readImportState(scopeDir);
  const current = ledger.sources[source.sourcePath];
  const previous = current && 'stagedAs' in current ? current : undefined;
  if (
    previous?.fileHash === fileHash &&
    previous.stagedAs === `imported/${options.stagedFilename}`
  ) {
    return { entry: previous, staged: false };
  }
  const stagedAs = await stageImportedMemory({
    scopeDir,
    sourcePath: source.sourcePath,
    originalName: source.originalName,
    fileHash,
    content: options.content,
    ...(previous && isLiveImportEntry(previous)
      ? { previousStagedAs: previous.stagedAs }
      : {}),
  });
  const entry = options.entry(stagedAs);
  ledger.sources[source.sourcePath] = entry;
  await writeImportState(scopeDir, ledger);
  return { entry, staged: true };
}

function newResult(): ClaudeMemoryImportResult {
  return {
    staged: 0,
    skippedUnchanged: 0,
    skippedOversize: 0,
    oversizePaths: [],
    skippedUndrainable: 0,
    deferred: 0,
    errors: [],
  };
}

/** A run's change to one ledger entry: a new entry, or only a fresh check time. */
type ImportStateChange = ImportStateEntry | { checkedAt: string; touch: true };

/**
 * Applies a run's ledger changes over the ledger as it is now, under the
 * scope's write lock, so entries another writer changed since the run read
 * the ledger (a consolidation stamping an import) are kept.
 */
async function writeImportStateChanges(
  scopeDir: string,
  changes: ReadonlyMap<string, ImportStateChange>,
): Promise<void> {
  await withMemoryWriteLock(scopeDir, async () => {
    const latest = await readImportState(scopeDir);
    for (const [sourcePath, change] of Array.from(changes)) {
      if (!('touch' in change)) {
        latest.sources[sourcePath] = change;
        continue;
      }
      const current = latest.sources[sourcePath];
      if (current) {
        latest.sources[sourcePath] = {
          ...current,
          checkedAt: change.checkedAt,
        };
      }
    }
    await writeImportState(scopeDir, latest);
  });
}

async function runLocalMemoryImport(
  options: LocalMemoryImportOptions,
  provider: LocalMemoryImportProvider,
): Promise<ClaudeMemoryImportResult> {
  const result = newResult();
  const checkedAt = options.checkedAt ?? new Date().toISOString();
  const scopeFilter =
    'scopeFilter' in options ? options.scopeFilter : undefined;
  const repoId = 'repoId' in options ? options.repoId : undefined;
  const originWorkspaceId = isWorkspaceOptions(options)
    ? options.workspaceId
    : undefined;
  let discovery;
  try {
    discovery = await provider.discover();
  } catch (error) {
    result.errors.push(errorMessage(error));
    return result;
  }
  const shouldProcessSource = (sourcePath: string): boolean =>
    options.sourcePaths === undefined ||
    options.sourcePaths.includes(sourcePath);
  result.oversizePaths = discovery.oversizeFiles.filter((sourcePath) =>
    shouldProcessSource(sourcePath),
  );
  result.skippedOversize = result.oversizePaths.length;
  if (result.skippedOversize > 0) {
    process.emitWarning(
      `Skipped ${result.skippedOversize} ${provider.displayName} memory file(s) over the 4 MiB source limit`,
      { code: 'LOCAL_MEMORY_IMPORT_OVERSIZE_SKIPPED' },
    );
  }

  const states = new Map<string, ImportState>();
  const changes = new Map<string, Map<string, ImportStateChange>>();
  const recordChange = (
    scopeDir: string,
    sourcePath: string,
    change: ImportStateChange,
  ): void => {
    const scopeChanges =
      changes.get(scopeDir) ?? new Map<string, ImportStateChange>();
    scopeChanges.set(sourcePath, change);
    changes.set(scopeDir, scopeChanges);
  };
  const ioUnavailableScopeDirs = new Set<string>();
  const stateForScope = async (
    scopeDir: string,
  ): Promise<ImportState | null> => {
    const existing = states.get(scopeDir);
    if (existing) {
      return existing;
    }
    if (ioUnavailableScopeDirs.has(scopeDir)) {
      return null;
    }
    try {
      const state = await readImportState(scopeDir);
      states.set(scopeDir, state);
      return state;
    } catch (error) {
      // Corrupt/schema-invalid ledgers recover to empty state in the reader;
      // a rejection here is a genuine filesystem I/O failure for the scope.
      ioUnavailableScopeDirs.add(scopeDir);
      result.errors.push(`${scopeDir}: ${errorMessage(error)}`);
      return null;
    }
  };

  const markSkipped = async (
    scopeDir: string,
    sourcePath: string,
    skipReason: ImportSkipReason,
  ): Promise<void> => {
    const state = await stateForScope(scopeDir);
    if (state === null) {
      return;
    }
    const previous = state.sources[sourcePath];
    if (previous && isLiveImportEntry(previous)) {
      await withMemoryWriteLock(scopeDir, async () => {
        try {
          const stagedPath = join(scopeDir, previous.stagedAs);
          await assertMemoryPathContained(scopeDir, stagedPath);
          await assertMemoryScopeLockHeld();
          await unlink(stagedPath);
        } catch (error) {
          if (!isNodeError(error, 'ENOENT')) {
            throw error;
          }
        }
      });
    }
    state.sources[sourcePath] = { checkedAt, skipReason };
    recordChange(scopeDir, sourcePath, state.sources[sourcePath]);
  };

  const oversizeScopes: Array<'user' | 'workspace'> = scopeFilter
    ? [scopeFilter]
    : isWorkspaceOptions(options)
      ? ['user', 'workspace']
      : ['user'];
  for (const sourcePath of discovery.oversizeFiles) {
    if (!shouldProcessSource(sourcePath)) {
      continue;
    }
    for (const scope of oversizeScopes) {
      const scopeDir = await resolveTargetScopeDir(
        options.ports,
        options,
        scope,
      );
      if (scopeDir !== null) {
        try {
          await markSkipped(scopeDir, sourcePath, 'oversize');
        } catch (error) {
          result.errors.push(`${sourcePath}: ${errorMessage(error)}`);
        }
      }
    }
  }

  const pending: PendingImport[] = [];
  const countedStagedPaths = new Set<string>();
  let pendingStagedBytes = 0;
  const orderedFiles = [...discovery.files].sort(
    (left, right) =>
      left.modifiedAt.getTime() - right.modifiedAt.getTime() ||
      left.sourcePath.localeCompare(right.sourcePath),
  );
  for (const source of orderedFiles) {
    if (!shouldProcessSource(source.sourcePath)) {
      continue;
    }
    let originalContent: string;
    try {
      originalContent = await readFile(source.sourcePath, 'utf8');
    } catch (error) {
      result.errors.push(`${source.sourcePath}: ${errorMessage(error)}`);
      continue;
    }
    const routed = provider.route(originalContent, source.modifiedAt);
    const scopeDir = await importDestination(
      options.ports,
      options,
      routed.scope,
    );
    if (scopeDir === null) {
      continue;
    }
    const state = await stateForScope(scopeDir);
    if (state === null) {
      continue;
    }
    const fileHash = createHash('sha256').update(originalContent).digest('hex');
    const existingEntry = state.sources[source.sourcePath];
    if (
      existingEntry &&
      'fileHash' in existingEntry &&
      existingEntry.fileHash === fileHash
    ) {
      result.skippedUnchanged += 1;
      if (existingEntry.checkedAt !== checkedAt) {
        state.sources[source.sourcePath] = {
          ...existingEntry,
          checkedAt,
        };
        recordChange(scopeDir, source.sourcePath, { checkedAt, touch: true });
      }
      const stagedPath = join(scopeDir, existingEntry.stagedAs);
      if (
        isLiveImportEntry(existingEntry) &&
        existingEntry.consolidatedAt === undefined &&
        !countedStagedPaths.has(stagedPath)
      ) {
        try {
          pendingStagedBytes += (await stat(stagedPath)).size;
          countedStagedPaths.add(stagedPath);
        } catch (error) {
          if (!isNodeError(error, 'ENOENT')) {
            result.errors.push(`${stagedPath}: ${errorMessage(error)}`);
          }
        }
      }
      continue;
    }
    pending.push({
      source,
      scopeDir,
      stagedContent: prepareStagedMemoryContent(routed.content),
      modified: routed.modified,
      fileHash,
      state,
    });
  }

  let stagedBytes = pendingStagedBytes;
  let capacityReached = false;
  for (const item of pending) {
    const stagedFilename = stagedFilenameForSource(
      item.source.sourcePath,
      item.source.originalName,
      item.fileHash,
    );
    if (
      !stagedImportFitsBudget({
        sourceTool: provider.sourceTool,
        sourcePath: item.source.sourcePath,
        stagedFilename,
        ...(repoId ? { repo: repoId } : {}),
        modified: item.modified,
        stagedContent: item.stagedContent,
      })
    ) {
      result.skippedUndrainable += 1;
      try {
        await markSkipped(item.scopeDir, item.source.sourcePath, 'undrainable');
      } catch (error) {
        result.errors.push(`${item.source.sourcePath}: ${errorMessage(error)}`);
      }
      process.emitWarning(
        `Skipped ${item.source.sourcePath}: its serialized prompt entry could never fit the consolidation imports input budget`,
        { code: 'LOCAL_MEMORY_IMPORT_UNDRAINABLE_SKIPPED' },
      );
      continue;
    }
    // Charge the exact prepared representation written to disk, matching
    // pendingStagedBytes' stat-derived sizes for files staged in earlier runs.
    const contentBytes = Buffer.byteLength(item.stagedContent, 'utf8');
    if (
      capacityReached ||
      stagedBytes + contentBytes > LOCAL_MEMORY_IMPORT_SOURCE_BUDGET_BYTES
    ) {
      capacityReached = true;
      result.deferred += 1;
      try {
        await markSkipped(item.scopeDir, item.source.sourcePath, 'deferred');
      } catch (error) {
        result.errors.push(`${item.source.sourcePath}: ${errorMessage(error)}`);
      }
      continue;
    }
    try {
      const recorded = await withMemoryWriteLock(item.scopeDir, () =>
        stageAndRecordImport({
          scopeDir: item.scopeDir,
          source: item.source,
          stagedFilename,
          fileHash: item.fileHash,
          content: item.stagedContent,
          entry: (stagedAs) =>
            stagedImportEntry({
              sourceTool: provider.sourceTool,
              fileHash: item.fileHash,
              checkedAt,
              stagedAs,
              ...(repoId ? { repo: repoId } : {}),
              ...(originWorkspaceId ? { workspaceId: originWorkspaceId } : {}),
              modified: item.modified,
            }),
        }),
      );
      item.state.sources[item.source.sourcePath] = recorded.entry;
      stagedBytes += contentBytes;
      if (recorded.staged) {
        result.staged += 1;
      } else {
        result.skippedUnchanged += 1;
        if (recorded.entry.checkedAt !== checkedAt) {
          recordChange(item.scopeDir, item.source.sourcePath, {
            checkedAt,
            touch: true,
          });
        }
      }
    } catch (error) {
      result.errors.push(`${item.source.sourcePath}: ${errorMessage(error)}`);
    }
  }
  if (result.deferred > 0) {
    process.emitWarning(
      `Deferred ${result.deferred} ${provider.displayName} memory file(s) after reaching the 256 KiB source import limit`,
      { code: 'LOCAL_MEMORY_IMPORT_DEFERRED' },
    );
  }

  for (const [scopeDir, scopeChanges] of Array.from(changes)) {
    try {
      await writeImportStateChanges(scopeDir, scopeChanges);
    } catch (error) {
      result.errors.push(`${scopeDir}: ${errorMessage(error)}`);
    }
  }
  return result;
}

export function runClaudeMemoryImport(
  options: ClaudeMemoryImportOptions,
): Promise<ClaudeMemoryImportResult> {
  return runLocalMemoryImport(options, {
    sourceTool: 'claude-code',
    displayName: 'Claude Code',
    discover: () =>
      discoverLocalMemoryImportFiles(
        { tool: 'claude-code', repoPath: options.repoPath },
        options.homes,
      ),
    route: routeClaudeMemoryContent,
  });
}

export function runCodexMemoryImport(
  options: CodexMemoryImportOptions,
): Promise<ClaudeMemoryImportResult> {
  return runLocalMemoryImport(options, {
    sourceTool: 'codex',
    displayName: 'Codex',
    discover: () =>
      discoverLocalMemoryImportFiles({ tool: 'codex' }, options.homes),
    route: routeCodexMemoryContent,
  });
}
