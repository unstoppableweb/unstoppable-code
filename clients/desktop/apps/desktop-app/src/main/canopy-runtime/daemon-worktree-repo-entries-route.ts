import { dirname, join } from 'node:path';
import {
  type ListWorktreeRepoEntriesRequest,
  WORKSPACE_ROOT_REPO_ID,
  type WorktreeRepoEntryData,
} from '@canopy/desktop-shared/types';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { validateId } from '../lib/validation';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { isDaemonWorktreeFolderId } from './daemon-worktree-read-route';
import {
  daemonWorktreeReadUnavailable,
  onDaemonSharedFailClosed,
} from './electron-daemon-worktree-access';

function isKnownNotDaemonHeld(projectId: string): boolean {
  return !isDaemonWorktreeFolderId(projectId) || isCoworkWorkspace(projectId);
}

export async function listWorktreeRepoEntriesInDaemon(
  request: ListWorktreeRepoEntriesRequest,
  notHeld: () => Promise<WorktreeRepoEntryData[]>,
): Promise<WorktreeRepoEntryData[]> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  if (isKnownNotDaemonHeld(request.projectId)) return notHeld();
  const answer = await onDaemonSharedFailClosed(
    'core.worktree.repoEntries.list',
    (session) =>
      session.query('core.worktree.repoEntries.list', {
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
      }),
  );
  if (answer === null) throw daemonWorktreeReadUnavailable();
  return onMainWorktreePath(
    answer.entries,
    resolveWorktreeCwd(request.projectId, request.worktreeId),
  );
}

function onMainWorktreePath(
  entries: readonly WorktreeRepoEntryData[],
  mainWorktree: string,
): WorktreeRepoEntryData[] {
  let daemonWorktree: string | undefined;
  return entries.map(({ repoId, repoName, repoPath }) => {
    const isRoot = repoId === WORKSPACE_ROOT_REPO_ID;
    const root = isRoot ? repoPath : dirname(dirname(repoPath));
    daemonWorktree ??= root;
    if (
      root !== daemonWorktree ||
      (!isRoot && repoPath !== join(root, 'repos', repoId))
    ) {
      throw daemonWorktreeReadUnavailable();
    }
    return {
      repoId,
      repoName,
      repoPath: isRoot ? mainWorktree : join(mainWorktree, 'repos', repoId),
    };
  });
}
