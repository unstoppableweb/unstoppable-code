import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  filesystemSnapshotFailure,
  isFilesystemSnapshotUnavailable,
  readFilesystemScope,
  type FilesystemEntryMutationHost,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';

/**
 * A Files scope refusal under the codes every write instruction declares.
 * Scope readers emit only notFound/invalidState; their kind and retry stay.
 */
export function asWriteScopeError(error: unknown): unknown {
  // A catalog the system refused to read is not a missing root.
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

/** Trusted roots; the core's mutation fence admits each write before it reaches here. */
export function createDaemonFilesystemWriteHost(
  resolveScope: FilesystemScopeResolver,
  fileWriteLockDirectory?: string,
  replaceScope?: Parameters<FilesystemScopeResolver>[0],
): FilesystemEntryMutationHost {
  const readRoots: FilesystemEntryMutationHost['roots'] = async (scope) => {
    try {
      const dependencies = await resolveScope(scope, 'directory');
      // As in Files read snapshots, visibility hides empty attachments, not trusted roots.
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
  // Only a single replacement gets a scoped host. Its admission and target
  // resolution need the same trusted catalog, with no host work in between.
  // Never reuse a snapshot for a later instruction or another scope.
  let snapshot: ReturnType<typeof readRoots> | undefined;
  const roots: FilesystemEntryMutationHost['roots'] = (scope) =>
    scope === replaceScope ? (snapshot ??= readRoots(scope)) : readRoots(scope);
  return {
    os: hostPlatformOperatingSystem(),
    roots,
    // Shared with desktop main, so their replaces of one file serialize.
    ...(fileWriteLockDirectory !== undefined && { fileWriteLockDirectory }),
    assertMutable: async (scope) => {
      // Admission is the core's mutation fence (CAN-4730 E2-G); this checks the root.
      await roots(scope);
    },
  };
}
