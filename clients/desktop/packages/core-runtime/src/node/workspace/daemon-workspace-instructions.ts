import { constants } from 'node:fs';
import { access, lstat, readFile, readlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import {
  CORE_WORKSPACE_INSTRUCTIONS_GRANTS,
  CORE_WORKSPACE_INSTRUCTIONS_QUERIES,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import type { GitRepositoryReader } from '../git/repository-reads';
import { IdentifierValidationError, validateId } from '../identifiers';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import {
  resolveProjectInstructionFile,
  type InstructionFileReadPort,
  type InstructionFileTarget,
} from './instruction-files';
import {
  createCoreWorkspaceInstructionsHandlers,
  readInstructionTarget,
  type CoreWorkspaceInstructionsHost,
} from './workspace-instructions';

/*
 * CAN-8801: the daemon's read-only host for `core.workspace.instructions.get`.
 * It resolves the target as Electron main does (apps/desktop-app main
 * lib/workspace-claude-md.ts): a source-backed workspace edits the reference
 * checkout's project instruction file, any other workspace its own
 * `CLAUDE.md` under the data root. The update stays with Electron main: a
 * write here could recreate a folder main just removed, and main still writes
 * the same file in process.
 */

/** The grants a daemon client needs for the instructions read. */
export const CORE_WORKSPACE_INSTRUCTIONS_CALLER_GRANTS = [
  CORE_WORKSPACE_INSTRUCTIONS_GRANTS.read,
] as const;

/** Node's instruction file reads, as desktop-shared's node ports read them. */
const NODE_INSTRUCTION_FILE_READS: InstructionFileReadPort = {
  lstat: (path) => lstat(path),
  readlink: (path) => readlink(path),
  readText: (path) => readFile(path, 'utf8'),
  assertReadable: (path) => access(path, constants.R_OK),
};

export interface DaemonWorkspaceInstructionsHostOptions {
  /** The canonical data root the daemon serves. */
  dataRoot: string;
  /** Instruction file reads; node's by default. */
  files?: InstructionFileReadPort;
  /**
   * The reference checkout of a configured source path: the work tree of its
   * Git common directory. Without it, or when it fails, the configured path.
   */
  repoRoot?: (sourceRepoPath: string) => Promise<string>;
}

/**
 * The reference checkout of a configured source path as the desktop finds it
 * (getRepoRootFromWorktree): the work tree of its Git common directory, else
 * the configured path. A caller's `signal` also bounds the Git read.
 */
export function gitReferenceRepoRoot(
  git: Pick<GitRepositoryReader, 'read'>,
  timeoutMs: number,
): (configured: string, signal?: AbortSignal) => Promise<string> {
  return async (configured, signal) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const commonDir = (
      await git.read({ kind: 'common-dir' }, configured, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        environment: undefined,
      })
    ).trim();
    if (commonDir === '') return configured;
    const resolved = isAbsolute(commonDir)
      ? commonDir
      : join(configured, commonDir);
    return dirname(resolved.replace(/[/\\]worktrees[/\\][^/\\]+$/, ''));
  };
}

/** The read-only host: an update is refused, as it is never routed here. */
export function createDaemonWorkspaceInstructionsHost(
  options: DaemonWorkspaceInstructionsHostOptions,
): CoreWorkspaceInstructionsHost {
  const { dataRoot } = options;
  const files = options.files ?? NODE_INSTRUCTION_FILE_READS;
  const manifests = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();

  async function sourceRepoPath(
    workspaceId: string,
  ): Promise<string | undefined> {
    const read = await manifests.read(workspaceId);
    if (read.authority !== 'ok') return undefined;
    const { sourceRepoPath: configured } = read.document;
    return typeof configured === 'string' && configured.length > 0
      ? configured
      : undefined;
  }

  async function referenceRepoRoot(configured: string): Promise<string> {
    if (!options.repoRoot) return configured;
    try {
      const root = await options.repoRoot(configured);
      return root.length > 0 ? root : configured;
    } catch {
      return configured;
    }
  }

  async function target(
    workspaceId: string,
  ): Promise<Pick<InstructionFileTarget, 'filePath'>> {
    validateId(workspaceId, 'workspaceId');
    const configured = await sourceRepoPath(workspaceId);
    return configured
      ? resolveProjectInstructionFile(
          await referenceRepoRoot(configured),
          files,
        )
      : { filePath: join(dataRoot, 'workspaces', workspaceId, 'CLAUDE.md') };
  }

  return {
    read: async (workspaceId) =>
      readInstructionTarget(await target(workspaceId), files),
    write: () =>
      Promise.reject(
        new Error('The daemon does not write workspace instructions.'),
      ),
    isInvalidWorkspaceId: (error) => error instanceof IdentifierValidationError,
  };
}

/** `core.workspace.instructions.get` over the daemon's read-only host. */
export function createCoreWorkspaceInstructionsReadModule(
  host: CoreWorkspaceInstructionsHost,
): RuntimeModule {
  const { queries } = createCoreWorkspaceInstructionsHandlers(host);
  return defineRuntimeModule({
    name: 'core.workspace.instructions',
    plane: 'core',
    definitions: {
      queries: CORE_WORKSPACE_INSTRUCTIONS_QUERIES,
      instructions: {},
      streams: {},
    },
    handlers: { queries, instructions: {}, streams: {} },
  });
}
