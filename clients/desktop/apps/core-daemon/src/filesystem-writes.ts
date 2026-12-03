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
): FilesystemEntryMutationHost {
  const roots: FilesystemEntryMutationHost['roots'] = async (scope) => {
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
  return {
    os: hostPlatformOperatingSystem(),
    roots,
    assertMutable: async (scope) => {
      // Admission is the core's mutation fence (CAN-4730 E2-G); this checks the root.
      await roots(scope);
    },
  };
}
