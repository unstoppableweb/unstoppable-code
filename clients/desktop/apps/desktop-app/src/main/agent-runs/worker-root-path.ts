import { readFilesystemScope } from '@canopy/core-runtime/node';
import type { WorkerAgentTurnLaunch } from '@canopy/protocol/canopy-core';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { getDaemonScopeResolver } from '../canopy-runtime/daemon-scope-resolver';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import {
  appManagedRootPath,
  isAppManagedRootId,
} from './app-managed-turn-root';

/**
 * The directory of a worker root in the scope's catalog, by id; null when
 * the catalog is unreadable or holds no such root. A served run resolves
 * its launch's `cwdRootId` through it (CAN-6995 S1b-2c). A Pipeline Editor
 * scope, and any app-managed id, never reads the catalog (CAN-9113).
 */
export async function workerRootPath(
  scope: { workspaceId: string; worktreeId: string },
  rootId: string,
  surface: WorkerAgentTurnLaunch['surface'],
): Promise<string | null> {
  if (
    scope.workspaceId === PIPELINE_EDITOR_PROJECT_ID ||
    isAppManagedRootId(rootId)
  )
    return appManagedRootPath(scope, rootId, surface);
  const ids = resolveWorktreeTargetIds(scope.workspaceId, scope.worktreeId);
  if (!ids) return null;
  const rootsScope = { workspaceId: ids.projectId, worktreeId: ids.worktreeId };
  try {
    const catalog = await readFilesystemScope(
      rootsScope,
      await (
        await getDaemonScopeResolver()
      )(rootsScope, 'roots'),
      'roots',
    );
    const root = catalog.roots.find(
      (candidate) =>
        candidate.kind !== 'attachments' && candidate.id === rootId,
    );
    return root?.absolutePath ?? null;
  } catch {
    return null;
  }
}
