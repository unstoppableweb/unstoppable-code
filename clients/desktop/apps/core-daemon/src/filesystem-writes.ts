import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  filesystemSnapshotFailure,
  isFilesystemSnapshotUnavailable,
  readFilesystemScope,
  type FilesystemEntryMutationHost,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';

export function asWriteScopeError(error: unknown): unknown {
  if (isFilesystemSnapshotUnavailable(error))
    return filesystemSnapshotFailure(error);
  if (
    !(error instanceof CanopyOperationError) ||
    !/^worker\.filesystem\.(roots|directory)\.(notFound|invalidState)$/.test(
      error.payload.code ?? '',
    )
  )
    return error;
  return new CanopyOperationError(
    { ...error.payload, code: 'worker.filesystem.root.notFound' },
    error.runtimeCause,
  );
}

export function createDaemonFilesystemWriteHost(
  resolveScope: FilesystemScopeResolver,
  fileWriteLockDirectory?: string,
  replaceScope?: Parameters<FilesystemScopeResolver>[0],
): FilesystemEntryMutationHost {
  const readRoots: FilesystemEntryMutationHost['roots'] = async (scope) => {
    try {
      const dependencies = await resolveScope(scope, 'directory');
      const catalog = await readFilesystemScope(
        scope,
        { ...dependencies, rootVisibility: () => Promise.resolve(true) },
        'directory',
      );
      return catalog.roots.map((root) => ({
        fileRootId: root.id,
        absolutePath: root.absolutePath,
        excludedDescendantRoots: root.excludedDescendantRoots,
      }));
    } catch (error) {
      throw asWriteScopeError(error);
    }
  };
  let snapshot: ReturnType<typeof readRoots> | undefined;
  const roots: FilesystemEntryMutationHost['roots'] = (scope) =>
    scope === replaceScope ? (snapshot ??= readRoots(scope)) : readRoots(scope);
  return {
    os: hostPlatformOperatingSystem(),
    roots,
    ...(fileWriteLockDirectory !== undefined && { fileWriteLockDirectory }),
    assertMutable: async (scope) => {
      await roots(scope);
    },
  };
}
