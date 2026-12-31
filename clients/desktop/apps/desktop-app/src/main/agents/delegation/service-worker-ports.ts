import type * as DelegationDiscoveryModule from './discovery';
import type * as ManageWorkspaceModule from './manage-workspace';

export { createOpenCodeDelegationRunner } from '@canopy/core-runtime/node/agent/providers/opencode';
export { createCopilotDelegationRunner } from '@canopy/core-runtime/node/agent/providers/copilot';
export { createAntigravityDelegationRunner } from '@canopy/core-runtime/node/agent/providers/antigravity';
export { createCursorDelegationRunner } from '@canopy/core-runtime/node/agent/providers/cursor';
export {
  createIsolatedDelegationWorktree,
  reconcileIsolatedDelegationWorktree,
} from './isolated-worktree';
export { withSubagentWorkerRuns } from '../../agent-runs/subagent-worker-runs';
export { createClaudeDelegationRunner } from './claude-runner';
export { createCodexDelegationRunner } from '@canopy/core-runtime/node/agent/providers/codex';
export { DelegationRouteRuntime } from './route-runtime';
export { observeDelegationWorkspace } from './workspace-observation';

export const loadDelegationDiscovery = (): Promise<
  typeof DelegationDiscoveryModule
> => import('./discovery');
export const loadManageWorkspace = (): Promise<typeof ManageWorkspaceModule> =>
  import('./manage-workspace');
