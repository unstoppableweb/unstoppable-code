import {
  buildMultiRepoPlanScopePrompt,
  type MultiRepoPlanScopePromptOptions,
} from '@canopy/execution-engine/lib/canopy-tool-prompt/worktree-session';
import { getWorkspaceType } from './workspace-registry';
import {
  readEffectiveWorkspaceConfig,
  type EffectiveWorkspaceConfig,
} from './workspace-source';

export { buildMultiRepoPlanScopePrompt, type MultiRepoPlanScopePromptOptions };

export async function buildPlanModeWorkspaceScopePrompt(
  projectId: string,
  selectedRepoId?: string,
): Promise<string | undefined> {
  if (getWorkspaceType(projectId) !== 'multi-repo') {
    return undefined;
  }

  const config = await readEffectiveWorkspaceConfig(projectId).catch(
    (): undefined => undefined,
  );
  if (!config) {
    return undefined;
  }

  const scopeConfig: Pick<
    EffectiveWorkspaceConfig,
    'repos' | 'sourceRepoPath'
  > = {
    repos: config.repos,
    sourceRepoPath: config.sourceRepoPath,
  };
  return buildMultiRepoPlanScopePrompt({
    repos: scopeConfig.repos,
    hasWorkspaceRootRepo: Boolean(scopeConfig.sourceRepoPath),
    selectedRepoId,
  });
}
