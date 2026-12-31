import { getCodeGraphWorktreeLifecycle } from '@canopy/desktop-shared/node/code-graph/lifecycle';
import { CODE_GRAPH_AVAILABILITY_PROMPT } from '@canopy/execution-engine/lib/canopy-tool-prompt/worktree-session';
import { isCodeGraphAvailableForWorkspace } from './code-graph-availability';
import { isCoworkWorkspace } from './workspace-registry';

export function buildCodeGraphAvailabilityPrompt(
  projectId: string,
  worktreeId: string,
  availability?: { liveAvailable: boolean; toolsAdvertised: boolean },
): string | undefined {
  if (isCoworkWorkspace(projectId)) {
    return undefined;
  }
  if (!isCodeGraphAvailableForWorkspace(projectId)) {
    return undefined;
  }
  if (
    availability !== undefined &&
    (!availability.liveAvailable || !availability.toolsAdvertised)
  ) {
    return undefined;
  }
  if (!getCodeGraphWorktreeLifecycle().hasGraph(projectId, worktreeId)) {
    return undefined;
  }
  return CODE_GRAPH_AVAILABILITY_PROMPT;
}
