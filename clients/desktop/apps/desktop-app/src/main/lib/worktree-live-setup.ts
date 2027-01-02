import { access, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { WORKTREE_CREATE_SETUP_OPERATION_KIND } from '@canopy/core-runtime/node/worktree/daemon-deferred-setups';
import { askOperationList } from './daemon-operation-list-route';
import { getWorkspaceWorktreeDir, getWorkspaceWorktreeReposDir } from './paths';
import { readWorkspaceWorktrees } from './workspace-persistence';
import { WorktreeArchiveRefusedError } from './worktree-archive-refusal';
import { isWorktreeGitSetupPending } from './worktree-git-setup';

export const WORKTREE_SETTING_UP_MESSAGE =
  'This worktree is still being set up. Archive or delete it again when setup has finished.';

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

async function gitHasStarted(
  workspaceId: string,
  worktreeId: string,
): Promise<boolean> {
  if (
    await exists(join(getWorkspaceWorktreeDir(workspaceId, worktreeId), '.git'))
  )
    return true;
  const repos = getWorkspaceWorktreeReposDir(workspaceId, worktreeId);
  const names = await readdir(repos).catch((): string[] => []);
  const started = await Promise.all(
    names.map((name) => exists(join(repos, name, '.git'))),
  );
  return started.includes(true);
}

async function setupRuns(
  workspaceId: string,
  worktreeId: string,
  kind: 'single-repo' | 'multi-repo',
): Promise<boolean> {
  const answer = await askOperationList({
    kinds: [WORKTREE_CREATE_SETUP_OPERATION_KIND],
    statuses: ['queued', 'running', 'paused'],
    scope: { workspaceId, worktreeId },
  }).catch(() => ({ state: 'unreachable' as const }));
  if (answer.state === 'listed' && answer.page.items.length > 0) return true;
  return (
    (kind === 'multi-repo' || answer.state === 'unserved') &&
    isWorktreeGitSetupPending(workspaceId, worktreeId)
  );
}

export async function assertWorktreeNotSettingUp(
  {
    workspaceId,
    worktreeId,
    retainAsArchivedContainer,
  }: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly retainAsArchivedContainer?: boolean;
  },
  kind: 'single-repo' | 'multi-repo',
): Promise<void> {
  if (retainAsArchivedContainer === false) return;
  const rows = await readWorkspaceWorktrees(workspaceId, {
    persistRemovalCleanup: false,
  });
  const row = rows.find(({ uuid }) => uuid === worktreeId);
  if (
    row?.setupPhase !== 'git-pending' ||
    row.creation?.state === 'recovery-required' ||
    row.healthIssue
  )
    return;
  if (
    (await gitHasStarted(workspaceId, worktreeId)) &&
    (await setupRuns(workspaceId, worktreeId, kind))
  )
    throw new WorktreeArchiveRefusedError('busy', WORKTREE_SETTING_UP_MESSAGE);
}
