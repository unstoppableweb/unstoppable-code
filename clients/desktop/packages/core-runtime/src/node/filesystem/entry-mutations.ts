import { lstat, readdir, realpath, rm, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  CanopyWorkspaceScope,
  WorkerFilesystemEntryDeleteParams,
  WorkerFilesystemEntryDeleteResult,
} from '@canopy/protocol/canopy-core';
import type {
  PlatformOperatingSystem,
  PlatformTrashServices,
} from '../../platform/platform-services';
import {
  CanopyOperationError,
  canopyCancelledError,
} from '../../runtime/errors';
import {
  assertOutsideExcludedDescendantRoots,
  entryMutationError,
  isPathInsideRoot,
  requireMutableRelativePath,
  resolveExistingEntryInsideRoot,
  type FilesystemEntryRoot,
} from './entry-mutation-guards';

export interface FilesystemEntryMutationHost {
  readonly os: PlatformOperatingSystem;
  assertMutable(this: void, scope: CanopyWorkspaceScope): void | Promise<void>;
  roots(
    this: void,
    scope: CanopyWorkspaceScope,
  ): Promise<readonly FilesystemEntryRoot[]>;
  readonly trash?: PlatformTrashServices;
  readonly fileWriteLimitBytes?: number;
  admitWrite?<Result>(
    this: void,
    scope: CanopyWorkspaceScope,
    run: () => Promise<Result>,
  ): Promise<Result>;
  beforeReplace?(this: void, scope: CanopyWorkspaceScope): Promise<void>;
  readonly fileWriteLockDirectory?: string;
}

export interface FilesystemEntryRemoveOptions {
  readonly recursive: boolean;
  readonly force: false;
}

export interface FilesystemEntryDeleteIo {
  beforeDelete?: () => Promise<void>;
  removeEntry?: (
    pathValue: string,
    options: FilesystemEntryRemoveOptions,
  ) => Promise<void>;
}

const DELETE_LABEL = 'Delete target';

export function normalizeEntryDeletePath(
  relativePath: string,
  os: PlatformOperatingSystem,
): string {
  return requireMutableRelativePath(relativePath, DELETE_LABEL, os);
}

function requireTrash(
  trash: PlatformTrashServices | undefined,
): PlatformTrashServices {
  if (!trash)
    throw entryMutationError(
      'worker.filesystem.trash.unavailable',
      "Couldn't move the item to the trash; no trash is available here. Nothing was deleted.",
    );
  return trash;
}

function notEmpty(runtimeCause?: unknown): CanopyOperationError {
  return entryMutationError(
    'worker.filesystem.entry.invalidState',
    "The folder isn't empty, and recursive is false. Nothing was deleted.",
    runtimeCause,
  );
}

function nonRecursiveTrashUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "This host can't move a folder to the trash with recursive false; send recursive true or delete it permanently. Nothing was deleted.",
    details: { option: 'recursive' },
    retry: { kind: 'never' },
  });
}

function isNotEmptyError(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? error.code
      : undefined;
  return code === 'ENOTEMPTY' || code === 'EEXIST';
}

async function removeEntry(
  pathValue: string,
  { recursive, force }: FilesystemEntryRemoveOptions,
): Promise<void> {
  if (recursive) return rm(pathValue, { recursive: true, force });
  if ((await lstat(pathValue)).isDirectory()) return rmdir(pathValue);
  return rm(pathValue, { recursive: false, force });
}

async function isFolder(pathValue: string): Promise<boolean> {
  try {
    return (await lstat(pathValue)).isDirectory();
  } catch {
    return false;
  }
}

async function applyDelete(
  targetPath: string,
  trash: PlatformTrashServices | undefined,
  recursive: boolean,
  io: FilesystemEntryDeleteIo | undefined,
): Promise<void> {
  if (trash) {
    if (!recursive && (await isFolder(targetPath)))
      throw nonRecursiveTrashUnavailable();
    try {
      await trash.trashItem(targetPath);
    } catch (error) {
      throw entryMutationError(
        'worker.filesystem.trash.failed',
        "Couldn't move the item to the trash.",
        error,
      );
    }
    return;
  }
  try {
    await (io?.removeEntry ?? removeEntry)(targetPath, {
      recursive,
      force: false,
    });
  } catch (error) {
    if (!recursive && isNotEmptyError(error)) throw notEmpty(error);
    throw error;
  }
}

export async function deleteFilesystemEntry(
  params: WorkerFilesystemEntryDeleteParams,
  context: {
    host: FilesystemEntryMutationHost;
    signal?: AbortSignal;
    io?: FilesystemEntryDeleteIo;
  },
): Promise<WorkerFilesystemEntryDeleteResult> {
  const { host, signal, io } = context;
  await host.assertMutable(params.scope);
  if (params.expectedVersion !== null)
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message:
        "This host can't compare expectedVersion; send null. Nothing was deleted.",
      details: { option: 'expectedVersion' },
      retry: { kind: 'never' },
    });
  const trash =
    params.disposition === 'trash' ? requireTrash(host.trash) : undefined;
  const root = (await host.roots(params.scope)).find(
    (candidate) => candidate.fileRootId === params.fileRootId,
  );
  if (!root) {
    throw entryMutationError(
      'worker.filesystem.root.notFound',
      `Unknown file root: ${params.fileRootId}`,
    );
  }
  const relativePath = normalizeEntryDeletePath(params.relativePath, host.os);
  const rootReal = await realpath(root.absolutePath);
  const targetPath = join(root.absolutePath, ...relativePath.split('/'));
  await resolveExistingEntryInsideRoot(targetPath, rootReal);
  const parentPath = dirname(targetPath);
  const parentReal = await realpath(parentPath);
  await assertOutsideExcludedDescendantRoots(root, [targetPath], {
    mayContainExcludedRoot: false,
  });
  if (!params.recursive && (await lstat(targetPath)).isDirectory()) {
    if ((await readdir(targetPath)).length > 0) throw notEmpty();
    if (trash) throw nonRecursiveTrashUnavailable();
  }
  await io?.beforeDelete?.();
  const currentParentReal = await realpath(parentPath);
  if (!isPathInsideRoot(currentParentReal, rootReal)) {
    throw entryMutationError(
      'worker.filesystem.entry.outsideRoot',
      'File is outside the selected worktree root.',
    );
  }
  if (currentParentReal !== parentReal) {
    throw entryMutationError(
      'worker.filesystem.entry.changed',
      "The item's folder changed while it was being deleted. Nothing was deleted.",
    );
  }
  if (signal?.aborted) throw canopyCancelledError();
  await applyDelete(targetPath, trash, params.recursive, io);
  return {
    deleted: true,
    deletedEntryCount: 1,
    disposition: params.disposition,
  };
}
