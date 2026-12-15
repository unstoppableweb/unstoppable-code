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

/**
 * Whether main knows, without asking the daemon, that the daemon does not
 * hold this workspace: a reserved, Bot, app-managed or sentinel id, or a
 * registered cowork workspace. Any other id (code, unregistered, unknown)
 * goes to the daemon, so the split never turns on daemon reachability
 * (Ruling 01:56 Dec 14). The in-process branch is a residual: remove it
 * when these workspace kinds move to the daemon.
 */
function isKnownNotDaemonHeld(projectId: string): boolean {
  return !isDaemonWorktreeFolderId(projectId) || isCoworkWorkspace(projectId);
}

/**
 * `worktree:list-repo-entries` for this computer's own windows (CAN-9912),
 * on macOS, Linux and Windows: every workspace not known to be held
 * elsewhere is listed by the daemon only. A latched, unreachable or
 * lease-lapsed daemon, one that does not advertise the read, or one that
 * does not grant it refuses as `unavailable` with nothing listed in process;
 * any other refusal is the answer. `notHeld` answers only a workspace main
 * knows the daemon does not hold.
 * Remote Control senders never come here (CAN-8398 residual, open-in.ts).
 */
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

/**
 * The daemon names checkouts under its canonical data root; main's
 * getWorktreePath keeps the configured spelling (an aliased or symlinked
 * root differs). Re-base each entry onto main's worktree path, as main's own
 * listing names them (root, then `repos/<repoId>`). An entry outside that
 * layout or under a second root fails closed: never a differently spelled
 * path.
 */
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
