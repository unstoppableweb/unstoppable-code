import { basename } from 'node:path';
import {
  importEntryFitsBudget,
  logicalMemorySourcePath,
  type MemoryImportSourceTool,
} from '@canopy/memory-consolidation/input-budget';
import { redactMemoryContent } from '@canopy/memory-consolidation/redaction';
import { memoryNoteIdAt } from '../note-identity';
import type { ImportStateStagedEntry } from './ledger';

/*
 * CAN-9905: where an external memory import stages a source, shared by the
 * importer (core-daemon) and the rebuild's restage (Electron main). Each
 * process supplies the project policy and the scope folders it resolves.
 */

/** A project's local memory policy, as the importer needs it. */
export type LocalMemoryImportPolicy =
  | { kind: 'scoped'; workspaceId: string; privateMemory: boolean }
  | { kind: 'unscoped' | 'blocked' | 'bot' };

/** A memory scope an import stages into. */
export type LocalMemoryImportScope =
  | { scope: 'user' }
  | { scope: 'workspace'; workspaceId: string };

/** What the process running an import or a restage resolves for it. */
export interface LocalMemoryImportPorts {
  /** The project's local memory policy now. */
  policy(location: {
    projectId: string;
    worktreeId: string;
  }): Promise<LocalMemoryImportPolicy>;
  /** The folder the scope's memory lives in. */
  scopeDir(scope: LocalMemoryImportScope): string;
}

/** Where Claude Code and Codex keep their memory, for the importer's reads. */
export interface LocalMemoryImportHomes {
  readonly claudeProjectsDir: string;
  readonly codexHome: string;
  readonly platform?: NodeJS.Platform | null;
}

/**
 * What decides where an import run stages a source: the project it imports
 * from (if any), whether it imports into user memory, and the scope it is
 * limited to. Every import option type is one.
 */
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

/**
 * The memory folder an import run stages a routed source into, applying the
 * current local memory policy of the project it imports from: none when that
 * project blocks memory, always the project when its memory is private,
 * otherwise the routed scope, and only within the run's scope filter. Null
 * when the run stages it nowhere.
 */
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

/** Whether a staged import's prompt entry can ever fit the input budget. */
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

/** The ledger entry for a source just staged as `stagedAs`, with a new note ID. */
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
