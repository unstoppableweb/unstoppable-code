import { lstat } from 'node:fs/promises';
import {
  memberCheckoutDirName,
  type MemberCheckoutRepo,
} from '@canopy/core-runtime/node/workspace/member-checkouts';
import { getWorkspaceWorktreeRepoDir } from './paths';

/**
 * A member's checkout in a multi-repo worktree: its own folder when that
 * exists (a member with its own repository, or a row created before shared
 * members were grouped), else its group owner's folder. `readConfiguredRepos`
 * lists every configured member and runs only when the own folder is absent.
 */
export async function resolveMemberCheckoutPath(
  workspaceId: string,
  worktreeId: string,
  repoId: string,
  readConfiguredRepos: () => Promise<readonly MemberCheckoutRepo[]>,
): Promise<string> {
  const ownPath = getWorkspaceWorktreeRepoDir(workspaceId, worktreeId, repoId);
  const ownExists = await lstat(ownPath).then(
    () => true,
    () => false,
  );
  if (ownExists) return ownPath;
  const configuredRepos = await readConfiguredRepos().catch(
    (): readonly MemberCheckoutRepo[] => [],
  );
  return getWorkspaceWorktreeRepoDir(
    workspaceId,
    worktreeId,
    memberCheckoutDirName(configuredRepos, repoId),
  );
}
