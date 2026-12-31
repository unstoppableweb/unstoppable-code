import { WORKSPACE_ROOT_REPO_ID } from '@canopy/desktop-shared/types';
import { readRepoRulesSessionBlock } from './state';

export function composeWorktreeRepoRules(
  workspaceId: string,
  worktreeId: string,
  selectedRepoId: string | undefined,
): Promise<string> {
  return readRepoRulesSessionBlock({
    workspaceId,
    worktreeId,
    ...(selectedRepoId !== undefined &&
      selectedRepoId !== WORKSPACE_ROOT_REPO_ID && { selectedRepoId }),
  });
}
