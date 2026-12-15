import { WORKSPACE_ROOT_REPO_ID } from '@canopy/desktop-shared/types';
import { readRepoRulesSessionBlock } from './state';

/**
 * A new chat's repository-rules block (CAN-9912). The daemon owns the policy
 * and composes the block from its own workspace records, so main sends only
 * the chat's identifiers: its checkout and, in a multi-repository workspace,
 * the member it opened in (the workspace root is the default). The daemon
 * reads the policy before it resolves or touches any checkout.
 */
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
