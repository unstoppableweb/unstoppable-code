/**
 * CAN-10170 RC3 (Bot modes): the checkout a `RunCheck` call names, read from
 * the workspace records in backend composition so the App Advisor tool does
 * not read them directly. The target rule (R3, R6): a worktree registered in
 * a Code project, and the git dir Canopy recorded for that repository. A Bot
 * home, a Cowork project or an unknown worktree resolves to `null`.
 */
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/desktop-shared/types';
import {
  readWorkspaceConfig,
  readWorkspaceWorktrees,
} from './workspace-persistence';
import { recordedRepositoryPath } from './workspace-recorded-repo';
import { getWorkspaceType } from './workspace-registry';
import { resolveWorktreeRepoPath } from './worktree-repo-path';

const realpathOrNull = (path: string): Promise<string | null> =>
  realpath(path).catch(() => null);

/** The checkout and recorded git dir a call names, or null (R3). */
export async function resolveRunCheckCheckout(input: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly repo?: string | undefined;
}): Promise<{ checkoutPath: string; gitCommonDir: string } | null> {
  const type = getWorkspaceType(input.projectId);
  if (type !== 'single-repo' && type !== 'multi-repo') return null;
  const worktrees = await readWorkspaceWorktrees(input.projectId);
  if (!worktrees.some((worktree) => worktree.uuid === input.worktreeId))
    return null;
  const config = await readWorkspaceConfig(input.projectId);
  const repoId = input.repo === WORKSPACE_ROOT_REPO_ID ? undefined : input.repo;
  if (
    repoId !== undefined &&
    (config.type !== 'multi-repo' ||
      !config.repos.some((repo) => repo.id === repoId))
  )
    return null;
  const recorded = recordedRepositoryPath(config, repoId);
  if (recorded === null) return null;
  const gitDir = join(recorded, '.git');
  return {
    checkoutPath: resolveWorktreeRepoPath({
      projectId: input.projectId,
      worktreeId: input.worktreeId,
      ...(repoId !== undefined ? { repoId } : {}),
    }),
    // An unresolvable recorded dir never matches git's answer: untrusted.
    gitCommonDir: (await realpathOrNull(gitDir)) ?? gitDir,
  };
}
