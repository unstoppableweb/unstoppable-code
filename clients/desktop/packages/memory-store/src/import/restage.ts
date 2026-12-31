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

export interface PreparedRestagedImport {
  entry: ImportStateStagedEntry;
  stagedContent: string;
}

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
