import type { CoreWorkspaceRepoRulesComposeParams } from '@canopy/protocol/canopy-core';
import { daemonWorkspaceRepoRulesRoute } from '../lib/daemon-workspace-repo-rules-route';

/**
 * Electron main's only use of `workspace_repo_rules` (CAN-9912). The daemon
 * owns the row (its only writer) and composes a new chat's session block
 * from it through `core.workspace.repoRules.compose`; main holds no policy
 * reader, path resolver or checkout reader. An unreachable daemon rejects
 * with `unavailable`, and the chat starts without the block.
 */
export async function readRepoRulesSessionBlock(
  params: CoreWorkspaceRepoRulesComposeParams,
): Promise<string> {
  return (await daemonWorkspaceRepoRulesRoute().compose(params)).block;
}
