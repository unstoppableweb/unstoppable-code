import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { MemoryImportSourceTool } from '@canopy/memory-consolidation/input-budget';
import {
  importDestination,
  isNodeError,
  stagedImportEntry,
  stagedImportFitsBudget,
  type ImportRoutingOptions,
  type LocalMemoryImportPorts,
  type LocalMemoryImportScope,
} from './destination';
import type { ImportStateStagedEntry } from './ledger';
import {
  routeClaudeMemoryContent,
  routeCodexMemoryContent,
  type RoutedMemoryContent,
} from './routing';
import { LOCAL_MEMORY_IMPORT_MAX_FILE_BYTES } from './sources';
import {
  prepareStagedMemoryContent,
  stagedFilenameForSource,
  stageImportedMemory,
} from './staging';

/*
 * CAN-9905: a rebuild's restage of one imported source (moved from Electron
 * main's memory/local/import/import-runner.ts). It stages exactly as the
 * importer would, through the same `ports`, so the process that rebuilds
 * (Electron main, or core-daemon's M2b run through main's host callback)
 * keeps the importer's routing without carrying the importer.
 */

/** The memory a rebuild restages into: a user or project scope, or a Bot's. */
export type LocalMemoryRestageTarget =
  | LocalMemoryImportScope
  | { scope: 'bot'; botId: string };

const ROUTE_BY_SOURCE_TOOL: Record<
  MemoryImportSourceTool,
  (raw: string, fileMtime: Date) => RoutedMemoryContent
> = {
  'claude-code': routeClaudeMemoryContent,
  codex: routeCodexMemoryContent,
};

/**
 * Why an import cannot be staged again into the memory being rebuilt:
 * `moved` when an import run would now stage it elsewhere or nowhere (its
 * routing or its project's local memory policy changed since it was
 * imported), `origin-unknown` when the project it came from was not
 * recorded, so its policy cannot be checked.
 */
export class ImportRestageRefusedError extends Error {
  constructor(
    readonly kind: 'moved' | 'origin-unknown',
    sourcePath: string,
  ) {
    super(
      kind === 'moved'
        ? `${sourcePath} no longer imports into this memory`
        : `${sourcePath} has no recorded project to check its policy`,
    );
    this.name = 'ImportRestageRefusedError';
  }
}

/**
 * The options the import run that stages this source into `target` runs
 * with, so a restage routes it exactly as that run would. Null when no run
 * could be identified: a project's import into user memory that did not
 * record its project.
 */
function restageRoutingOptions(
  target: LocalMemoryRestageTarget,
  previous: ImportStateStagedEntry,
): ImportRoutingOptions | null {
  if (target.scope === 'bot') return null;
  if (previous.sourceTool === 'codex') return { userScope: true };
  switch (target.scope) {
    case 'user':
      return previous.workspaceId === undefined
        ? null
        : {
            userScope: true,
            workspaceId: previous.workspaceId,
            scopeFilter: 'user',
          };
    case 'workspace':
      return { workspaceId: target.workspaceId, scopeFilter: 'workspace' };
  }
}

/**
 * Stages one previously imported source again from its original file, the
 * way an import run stages it: same routing and local memory policy,
 * normalization, redaction, size and budget limits, staged name, and ledger
 * entry shape. It stages only into `scopeDir`, the memory being rebuilt
 * (`target`), and only when the import run for that memory would stage the
 * source there today; otherwise it rejects with
 * {@link ImportRestageRefusedError}, and the run for the memory it now
 * belongs to imports it there. The caller writes the returned entry to the
 * ledger. Rejects, staging nothing, when the original is not a readable
 * regular file within the source size limit, or its prompt entry could never
 * fit the consolidation input budget; it also refuses to replace a staged
 * file that already exists under the new name.
 */
export interface PreparedRestagedImport {
  entry: ImportStateStagedEntry;
  stagedContent: string;
}

/**
 * Pure read-only validation and staging preparation for a rebuild restage
 * (CAN-9910 M2b). Reads and routes `sourcePath`, checks budgets and collision
 * with existing staged files, and returns the ledger entry plus redacted
 * content without writing to `<scopeDir>/imported/` so core-daemon can stage
 * the file atomically inside its own locked rebuild transaction.
 */
export async function prepareRestagedImportSource(options: {
  ports: LocalMemoryImportPorts;
  scopeDir: string;
  target: LocalMemoryRestageTarget;
  sourcePath: string;
  previous: ImportStateStagedEntry;
  checkedAt?: string;
}): Promise<PreparedRestagedImport> {
  const { scopeDir, sourcePath, previous } = options;
  if (options.target.scope === 'bot') {
    throw new ImportRestageRefusedError('moved', sourcePath);
  }
  const sourceTool = previous.sourceTool ?? 'claude-code';
  const routing = restageRoutingOptions(options.target, previous);
  if (routing === null) {
    throw new ImportRestageRefusedError('origin-unknown', sourcePath);
  }
  const info = await stat(sourcePath);
  if (!info.isFile()) {
    throw new Error(`${sourcePath} is not a file`);
  }
  if (info.size > LOCAL_MEMORY_IMPORT_MAX_FILE_BYTES) {
    throw new Error(`${sourcePath} is over the 4 MiB source limit`);
  }
  const originalContent = await readFile(sourcePath, 'utf8');
  const routed = ROUTE_BY_SOURCE_TOOL[sourceTool](originalContent, info.mtime);
  if (
    (await importDestination(options.ports, routing, routed.scope)) !== scopeDir
  ) {
    throw new ImportRestageRefusedError('moved', sourcePath);
  }
  const stagedContent = prepareStagedMemoryContent(routed.content);
  const fileHash = createHash('sha256').update(originalContent).digest('hex');
  const stagedFilename = stagedFilenameForSource(
    sourcePath,
    basename(sourcePath),
    fileHash,
  );
  if (
    !stagedImportFitsBudget({
      sourceTool,
      sourcePath,
      stagedFilename,
      ...(previous.repo ? { repo: previous.repo } : {}),
      modified: routed.modified,
      stagedContent,
    })
  ) {
    throw new Error(
      `${sourcePath} could never fit the consolidation imports input budget`,
    );
  }
  const alreadyStaged = await stat(
    join(scopeDir, 'imported', stagedFilename),
  ).then(
    () => true,
    (error: unknown) => {
      if (isNodeError(error, 'ENOENT')) return false;
      throw error;
    },
  );
  if (alreadyStaged) {
    throw new Error(`imported/${stagedFilename} already exists`);
  }
  const entry = stagedImportEntry({
    sourceTool,
    fileHash,
    checkedAt: options.checkedAt ?? new Date().toISOString(),
    stagedAs: `imported/${stagedFilename}`,
    ...(previous.repo ? { repo: previous.repo } : {}),
    ...(routing.workspaceId ? { workspaceId: routing.workspaceId } : {}),
    modified: routed.modified,
  });
  return { entry, stagedContent };
}

export async function restageImportSource(options: {
  ports: LocalMemoryImportPorts;
  scopeDir: string;
  target: LocalMemoryRestageTarget;
  sourcePath: string;
  previous: ImportStateStagedEntry;
  checkedAt?: string;
}): Promise<ImportStateStagedEntry> {
  const { entry, stagedContent } = await prepareRestagedImportSource(options);
  try {
    await stageImportedMemory({
      scopeDir: options.scopeDir,
      sourcePath: options.sourcePath,
      originalName: basename(options.sourcePath),
      fileHash: entry.fileHash,
      content: stagedContent,
      createOnly: true,
    });
  } catch (error) {
    if (isNodeError(error, 'EEXIST')) {
      throw new Error(`${entry.stagedAs} already exists`);
    }
    throw error;
  }
  return entry;
}
