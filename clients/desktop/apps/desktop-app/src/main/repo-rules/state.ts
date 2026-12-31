import type { CoreWorkspaceRepoRulesComposeParams } from '@canopy/protocol/canopy-core';
import { daemonWorkspaceRepoRulesRoute } from '../lib/daemon-workspace-repo-rules-route';

export async function readRepoRulesSessionBlock(
  params: CoreWorkspaceRepoRulesComposeParams,
): Promise<string> {
  return (await daemonWorkspaceRepoRulesRoute().compose(params)).block;
}
