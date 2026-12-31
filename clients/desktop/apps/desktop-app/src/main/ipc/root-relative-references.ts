import { CanopyOperationError } from '@canopy/core-runtime';
import { resolveFilesystemRootRelativePath } from '@canopy/core-runtime/node';
import {
  WORKER_FILESYSTEM_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { resolveRealPathInside } from '../lib/path-safety';

export type ReferenceRoots = readonly { id: string; absolutePath: string }[];

export async function readReferenceRoots(
  dispatcher: DesktopCanopyDispatcher,
  caller: CanopyCallerDescriptor,
  projectId: string,
  worktreeId: string,
): Promise<ReferenceRoots> {
  const { legacyResult } = await dispatcher.queryFileTreeRootsForLegacyIpc(
    { scope: { workspaceId: projectId, worktreeId } },
    { caller: { ...caller, grants: [WORKER_FILESYSTEM_GRANTS.read] } },
  );
  return legacyResult.roots.map((root) => ({
    id: root.repoId,
    absolutePath: root.absolutePath,
  }));
}

export async function resolveRootRelativeReference(
  roots: ReferenceRoots,
  fileRootId: string,
  relativePath: string,
): Promise<{ absolutePath: string } | 'unsafe' | null> {
  let candidate: string;
  try {
    candidate = resolveFilesystemRootRelativePath(
      roots,
      fileRootId,
      relativePath,
    );
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === 'worker.filesystem.file.outsideRoots'
    )
      return 'unsafe';
    return null;
  }
  const root = roots.find((entry) => entry.id === fileRootId);
  if (!root) return null;
  try {
    return {
      absolutePath: await resolveRealPathInside(root.absolutePath, candidate),
    };
  } catch {
    return null;
  }
}
