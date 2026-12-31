import { basename } from 'node:path';
import {
  importEntryFitsBudget,
  logicalMemorySourcePath,
  type MemoryImportSourceTool,
} from '@canopy/memory-consolidation/input-budget';
import { redactMemoryContent } from '@canopy/memory-consolidation/redaction';
import { memoryNoteIdAt } from '../note-identity';
import type { ImportStateStagedEntry } from './ledger';

export type LocalMemoryImportPolicy =
  | { kind: 'scoped'; workspaceId: string; privateMemory: boolean }
  | { kind: 'unscoped' | 'blocked' | 'bot' };

export type LocalMemoryImportScope =
  | { scope: 'user' }
  | { scope: 'workspace'; workspaceId: string };

export interface LocalMemoryImportPorts {
  policy(location: {
    projectId: string;
    worktreeId: string;
  }): Promise<LocalMemoryImportPolicy>;
  scopeDir(scope: LocalMemoryImportScope): string;
}

export interface LocalMemoryImportHomes {
  readonly claudeProjectsDir: string;
  readonly codexHome: string;
  readonly platform?: NodeJS.Platform | null;
}

export interface ImportRoutingOptions {
  workspaceId?: string;
  worktreeId?: string;
  userScope?: true;
  scopeFilter?: 'user' | 'workspace';
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isNodeError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

export function isWorkspaceOptions<T extends ImportRoutingOptions>(
  options: T,
): options is T & { workspaceId: string } {
  return typeof options.workspaceId === 'string';
}

function projectPolicy(
  ports: LocalMemoryImportPorts,
  options: { workspaceId: string; worktreeId?: string },
): Promise<LocalMemoryImportPolicy> {
  return ports.policy({
    projectId: options.workspaceId,
    worktreeId: options.worktreeId ?? options.workspaceId,
  });
}

async function resolveWorkspaceScopeDir(
  ports: LocalMemoryImportPorts,
  options: { workspaceId: string; worktreeId?: string },
): Promise<string | null> {
  const policy = await projectPolicy(ports, options);
  return policy.kind === 'scoped'
    ? ports.scopeDir({ scope: 'workspace', workspaceId: policy.workspaceId })
    : null;
}

export async function resolveTargetScopeDir(
  ports: LocalMemoryImportPorts,
  options: ImportRoutingOptions,
  scope: 'user' | 'workspace',
): Promise<string | null> {
  if (isWorkspaceOptions(options)) {
    const policy = await projectPolicy(ports, options);
    if (policy.kind !== 'scoped') return null;
    if (policy.privateMemory) {
      return options.userScope === true
        ? null
        : ports.scopeDir({
            scope: 'workspace',
            workspaceId: policy.workspaceId,
          });
    }
  }
  if (scope === 'user') {
    return ports.scopeDir({ scope: 'user' });
  }
  return isWorkspaceOptions(options)
    ? resolveWorkspaceScopeDir(ports, options)
    : null;
}

export async function importDestination(
  ports: LocalMemoryImportPorts,
  options: ImportRoutingOptions,
  routedScope: 'user' | 'workspace',
): Promise<string | null> {
  const policy = isWorkspaceOptions(options)
    ? await projectPolicy(ports, options)
    : null;
  if (policy?.kind === 'blocked' || policy?.kind === 'unscoped') return null;
  const scope =
    policy?.kind === 'scoped' && policy.privateMemory
      ? 'workspace'
      : routedScope;
  if (options.scopeFilter !== undefined && scope !== options.scopeFilter) {
    return null;
  }
  return resolveTargetScopeDir(ports, options, scope);
}

export function stagedImportFitsBudget(options: {
  sourceTool: MemoryImportSourceTool;
  sourcePath: string;
  stagedFilename: string;
  repo?: string;
  modified: string;
  stagedContent: string;
}): boolean {
  return importEntryFitsBudget({
    filename: options.stagedFilename,
    originalPath: redactMemoryContent(
      logicalMemorySourcePath(options.sourceTool, options.sourcePath),
    ),
    sourceFilename: redactMemoryContent(basename(options.sourcePath)),
    ...(options.repo ? { repo: options.repo } : {}),
    modified: options.modified,
    content: options.stagedContent,
    sourceTool: options.sourceTool,
  });
}

export function stagedImportEntry(options: {
  sourceTool: MemoryImportSourceTool;
  fileHash: string;
  checkedAt: string;
  stagedAs: string;
  repo?: string;
  workspaceId?: string;
  modified: string;
}): ImportStateStagedEntry {
  const importedMs = Date.now();
  return {
    fileHash: options.fileHash,
    importedAt: new Date(importedMs).toISOString(),
    noteId: memoryNoteIdAt(importedMs),
    checkedAt: options.checkedAt,
    stagedAs: options.stagedAs,
    ...(options.repo ? { repo: options.repo } : {}),
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    modified: options.modified,
    ...(options.sourceTool === 'codex' ? { sourceTool: 'codex' } : {}),
  };
}
