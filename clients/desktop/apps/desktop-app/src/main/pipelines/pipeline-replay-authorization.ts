import type { ChildPipelineAuthorization } from '@canopy/execution-engine/node/pipelines/executor/child-pipeline-resolver';
import type {
  ExecutionState,
  ExecutionOptions,
} from '@canopy/execution-engine/node/pipelines/executor';
import type { ResourceContextDecision } from '@canopy/execution-engine/lib/resource-context-policy';
import { parseSharedPipelineLocalId } from '@canopy/desktop-shared/pipelines/shared-pipeline-id';
import { assertOrganizationPipelineAllowed } from '../organization-capabilities/pipeline-gate';
import { getStoredPipelineBySource } from './pipeline-service';
import {
  backgroundExecutionDeniedMessage,
  backgroundExecutionRetryMessage,
} from '@canopy/desktop-shared/node/background-execution-context';
import {
  authorizeBackgroundExecution,
  backgroundExecutionContextEnabled,
  persistedPipelineContextResources,
  resolveBackgroundWorkspaceContext,
} from '../services/background-execution-context';

type ReplayAuthorization = Pick<
  ExecutionOptions,
  'executionContext' | 'childPipelineAuthorizations'
>;

async function decidePipelineReplay(state: ExecutionState): Promise<
  | {
      readonly decision: ResourceContextDecision;
      readonly authorization: ReplayAuthorization;
    }
  | undefined
> {
  const shared = parseSharedPipelineLocalId(state.pipeline_id);
  if (shared)
    await assertOrganizationPipelineAllowed(state.project_id, shared.remoteId);
  if (!backgroundExecutionContextEnabled()) return undefined;
  const authorizations: ChildPipelineAuthorization[] = [];
  const executionContext =
    state.execution_context ??
    (state.project_id
      ? await resolveBackgroundWorkspaceContext(
          state.project_id,
          state.worktree_id,
        )
      : undefined);
  const decision = await authorizeBackgroundExecution(
    executionContext,
    persistedPipelineContextResources(state, getStoredPipelineBySource),
    state.project_id
      ? { projectId: state.project_id, worktreeId: state.worktree_id }
      : state.scope === 'global'
        ? { scope: 'global' }
        : undefined,
    authorizations,
  );
  return {
    decision,
    authorization: {
      executionContext,
      childPipelineAuthorizations: authorizations,
    },
  };
}

export async function isPipelineReplayRefused(
  state: ExecutionState,
): Promise<boolean> {
  const decision = (await decidePipelineReplay(state))?.decision;
  return (
    decision !== undefined && !decision.allow && decision.transient !== true
  );
}

export async function authorizePipelineReplay(
  state: ExecutionState,
): Promise<ReplayAuthorization | undefined> {
  const decided = await decidePipelineReplay(state);
  if (decided === undefined) return undefined;
  const { decision, authorization } = decided;
  if (!decision.allow)
    throw new Error(
      decision.transient
        ? backgroundExecutionRetryMessage('run')
        : backgroundExecutionDeniedMessage(decision.reason, {
            ...(decision.subject ? { subject: decision.subject } : {}),
          }),
    );
  return authorization;
}
