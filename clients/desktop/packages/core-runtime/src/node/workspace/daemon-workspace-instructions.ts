import { constants } from 'node:fs';
import {
  access,
  lstat,
  open,
  readFile,
  readlink,
  realpath,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import {
  CORE_WORKSPACE_INSTRUCTIONS_GRANTS,
  CORE_WORKSPACE_INSTRUCTIONS_INSTRUCTIONS,
  CORE_WORKSPACE_INSTRUCTIONS_QUERIES,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import { CanopyOperationError } from '../../runtime/errors';
import {
  evaluateDaemonStorageWrite,
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '../../storage';
import type {
  GitChildEnvironment,
  GitRepositoryReader,
} from '../git/repository-reads';
import { IdentifierValidationError, validateId } from '../identifiers';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import { normalizeCoreWorkspaceActivitySectionOrder } from './core-workspace-projection';
import {
  instructionFileErrorCode,
  resolveProjectInstructionFile,
  UnsupportedInstructionLayoutError,
  writeProjectInstructionFile,
  type InstructionFileReadPort,
  type InstructionFileTarget,
  type InstructionFileWritePort,
} from './instruction-files';
import {
  createCoreWorkspaceInstructionsHandlers,
  readInstructionTarget,
  writeInstructionTarget,
  type CoreWorkspaceInstructionsHost,
} from './workspace-instructions';
import { createWorkspaceItemStoreLocks } from './workspace-note-items';

export const CORE_WORKSPACE_INSTRUCTIONS_CALLER_GRANTS = [
  CORE_WORKSPACE_INSTRUCTIONS_GRANTS.read,
] as const;

export const CORE_WORKSPACE_INSTRUCTIONS_WRITE_CALLER_GRANTS = [
  CORE_WORKSPACE_INSTRUCTIONS_GRANTS.write,
] as const;

export const NODE_INSTRUCTION_FILE_READS: InstructionFileReadPort = {
  lstat: (path) => lstat(path),
  readlink: (path) => readlink(path),
  readText: (path) => readFile(path, 'utf8'),
  assertReadable: (path) => access(path, constants.R_OK),
};

const NODE_INSTRUCTION_FILE_WRITES: Pick<
  InstructionFileWritePort,
  'writeText'
> = {
  writeText: async (path, content) => {
    const flags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0);
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(path, flags, 0o666);
    } catch (error: unknown) {
      const code = instructionFileErrorCode(error);
      if (code === 'ELOOP')
        throw refusal(
          'permission_denied',
          'The instruction file links outside the repository folder.',
        );
      if (code === 'ENXIO' || code === 'EOPNOTSUPP' || code === 'EISDIR')
        throw new UnsupportedInstructionLayoutError(
          'Instruction file must be a regular file.',
        );
      throw error;
    }
    try {
      if (!(await handle.stat()).isFile())
        throw new UnsupportedInstructionLayoutError(
          'Instruction file must be a regular file.',
        );
      await writeFile(handle, content, 'utf8');
    } finally {
      await handle.close();
    }
  },
};

export interface DaemonWorkspaceInstructionsHostOptions {
  dataRoot: string;
  files?: InstructionFileReadPort;
  repoRoot?: (sourceRepoPath: string) => Promise<string>;
  installLocalCopy?: (filePath: string, content: string) => Promise<void>;
  ownership?: readonly StorageOwnershipRow[];
  platform?: StorageHostPlatform;
}

function refusal(
  kind:
    | 'permission_denied'
    | 'not_found'
    | 'capability_unavailable'
    | 'failed_precondition',
  message: string,
): CanopyOperationError {
  const code =
    kind === 'not_found'
      ? ('core.workspace.instructions.workspaceNotFound' as const)
      : kind === 'failed_precondition'
        ? ('core.workspace.instructions.preconditionFailed' as const)
        : undefined;
  return new CanopyOperationError({
    kind,
    code,
    message,
    retry: { kind: 'never' },
  });
}

function mapFilesystemWriteError(error: unknown): unknown {
  if (
    error instanceof CanopyOperationError ||
    error instanceof IdentifierValidationError ||
    error instanceof UnsupportedInstructionLayoutError
  )
    return error;
  const code = instructionFileErrorCode(error);
  if (code === undefined) return error;
  if (code === 'ENOSPC' || code === 'EDQUOT')
    return new CanopyOperationError(
      {
        kind: 'resource_exhausted',
        message:
          "Couldn't save workspace instructions because there isn't enough disk space.",
        retry: { kind: 'never' },
      },
      error,
    );
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')
    return new CanopyOperationError(
      {
        kind: 'permission_denied',
        message:
          "Couldn't save workspace instructions because the file isn't writable.",
        retry: { kind: 'never' },
      },
      error,
    );
  if (code === 'EAGAIN')
    return new CanopyOperationError(
      {
        kind: 'conflict',
        message:
          "Couldn't save workspace instructions because they changed while saving. Try again to finish this change.",
        retry: { kind: 'same_request' },
      },
      error,
    );
  return new CanopyOperationError(
    {
      kind: 'internal',
      message:
        "Couldn't save workspace instructions because of a filesystem error. Try again to finish this change.",
      retry: { kind: 'same_request' },
    },
    error,
  );
}

async function isDirectory(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() ?? false;
}

async function staysInside(folder: string, path: string): Promise<boolean> {
  const canonicalFolder = await realpath(folder);
  let target: string;
  try {
    target = await realpath(path);
  } catch (error: unknown) {
    const code: unknown =
      error instanceof Error ? Reflect.get(error, 'code') : null;
    if (code === 'ELOOP') return false;
    if (code !== 'ENOENT') throw error;
    const entry = await lstat(path).catch((statError: unknown) => {
      if (
        statError instanceof Error &&
        Reflect.get(statError, 'code') === 'ENOENT'
      )
        return null;
      throw statError;
    });
    if (entry !== null) return false;
    target = join(await realpath(dirname(path)), basename(path));
  }
  const fromFolder = relative(canonicalFolder, target);
  return (
    fromFolder !== '' &&
    !isAbsolute(fromFolder) &&
    fromFolder.split(/[/\\]/)[0] !== '..'
  );
}

function assertDaemonLocalCopyAdmitted(
  rows: readonly StorageOwnershipRow[],
  platform: StorageHostPlatform | undefined,
): void {
  const decision = evaluateDaemonStorageWrite(
    'workspace_claude_md',
    rows,
    platform,
  );
  if (decision.allowed) return;
  throw refusal(
    'failed_precondition',
    new StorageWriteRefusedError(
      'workspace_claude_md',
      'daemon',
      decision.reason,
    ).message,
  );
}

export function gitReferenceRepoRoot(
  git: Pick<GitRepositoryReader, 'read'>,
  timeoutMs: number,
): (
  configured: string,
  signal?: AbortSignal,
  environment?: GitChildEnvironment,
) => Promise<string> {
  return async (configured, signal, environment) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const commonDir = (
      await git.read({ kind: 'common-dir' }, configured, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        environment,
      })
    ).trim();
    if (commonDir === '') return configured;
    const resolved = isAbsolute(commonDir)
      ? commonDir
      : join(configured, commonDir);
    return dirname(resolved.replace(/[/\\]worktrees[/\\][^/\\]+$/, ''));
  };
}

export function createDaemonWorkspaceInstructionsHost(
  options: DaemonWorkspaceInstructionsHostOptions,
): CoreWorkspaceInstructionsHost {
  const { dataRoot, installLocalCopy } = options;
  const files = options.files ?? NODE_INSTRUCTION_FILE_READS;
  const readers = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  });
  const manifests = readers.manifest();
  const index = readers.index(normalizeCoreWorkspaceActivitySectionOrder);
  const withSaveLock = createWorkspaceItemStoreLocks();

  async function isListed(workspaceId: string): Promise<boolean> {
    const { entries } = await index.readStored();
    return entries.some(({ id }) => id === workspaceId);
  }

  async function assertDirectory(
    path: string,
    message = 'The workspace folder no longer exists.',
  ): Promise<void> {
    if (!(await isDirectory(path))) throw refusal('not_found', message);
  }

  async function sourceRepoPath(
    workspaceId: string,
    options?: { readonly refuseUnreadable?: boolean },
  ): Promise<string | undefined> {
    const read = await manifests.read(workspaceId);
    if (read.authority === 'unreadable' && options?.refuseUnreadable)
      throw refusal(
        'failed_precondition',
        'The workspace manifest cannot be read.',
      );
    if (read.authority !== 'ok') return undefined;
    const { sourceRepoPath: configured } = read.document;
    return typeof configured === 'string' &&
      configured.length > 0 &&
      isAbsolute(configured)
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
    write: async (workspaceId, content, caller) => {
      if (!isDesktopPeerCaller(caller))
        throw refusal(
          'permission_denied',
          'Only the desktop app may save workspace instructions.',
        );
      if (!installLocalCopy)
        throw refusal(
          'capability_unavailable',
          'This daemon does not save workspace instructions.',
        );
      validateId(workspaceId, 'workspaceId');
      await withSaveLock(workspaceId, async () => {
        try {
          if (!(await isListed(workspaceId)))
            throw refusal('not_found', 'The workspace is not in the index.');
          const workspacesRoot = join(dataRoot, 'workspaces');
          const folder = join(workspacesRoot, workspaceId);
          await assertDirectory(folder);
          if (!(await staysInside(workspacesRoot, folder)))
            throw refusal(
              'permission_denied',
              'The workspace folder links outside the workspaces directory.',
            );
          const configured = await sourceRepoPath(workspaceId, {
            refuseUnreadable: true,
          });
          if (configured) {
            const repoRoot = await referenceRepoRoot(configured);
            await assertDirectory(
              repoRoot,
              'The repository folder no longer exists.',
            );
            const file = await resolveProjectInstructionFile(repoRoot, files);
            if (
              !(await staysInside(repoRoot, file.filePath)) ||
              (file.mirrorPath !== undefined &&
                !(await staysInside(repoRoot, file.mirrorPath)))
            )
              throw refusal(
                'permission_denied',
                'The instruction file links outside the repository folder.',
              );
            await writeInstructionTarget(file, content, {
              ensureDirectory: (path) =>
                assertDirectory(
                  path,
                  'The repository folder no longer exists.',
                ),
              writeTarget: (writeTarget, text) =>
                writeProjectInstructionFile(
                  writeTarget,
                  text,
                  NODE_INSTRUCTION_FILE_WRITES,
                ),
            });
            return;
          }
          assertDaemonLocalCopyAdmitted(
            options.ownership ?? STORAGE_OWNERSHIP,
            options.platform,
          );
          const filePath = join(folder, 'CLAUDE.md');
          if (!(await staysInside(folder, filePath)))
            throw refusal(
              'permission_denied',
              'CLAUDE.md links outside the workspace folder.',
            );
          await writeInstructionTarget({ filePath }, content, {
            ensureDirectory: assertDirectory,
            writeTarget: ({ filePath: path }, text) =>
              installLocalCopy(path, text),
          });
        } catch (error: unknown) {
          throw mapFilesystemWriteError(error);
        }
      });
    },
    isInvalidWorkspaceId: (error) => error instanceof IdentifierValidationError,
  };
}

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

export function createCoreWorkspaceInstructionsModule(
  host: CoreWorkspaceInstructionsHost,
): RuntimeModule {
  const { queries, instructions } =
    createCoreWorkspaceInstructionsHandlers(host);
  return defineRuntimeModule({
    name: 'core.workspace.instructions',
    plane: 'core',
    definitions: {
      queries: CORE_WORKSPACE_INSTRUCTIONS_QUERIES,
      instructions: CORE_WORKSPACE_INSTRUCTIONS_INSTRUCTIONS,
      streams: {},
    },
    handlers: { queries, instructions, streams: {} },
  });
}
