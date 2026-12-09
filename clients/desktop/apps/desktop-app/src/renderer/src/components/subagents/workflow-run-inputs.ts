import { getModelDisplayName } from '@canopy/agent-transcript/lib/model-resolver';
import type { WorkflowRunSubagentInput } from '@canopy/agent-transcript';
import type { WorkflowRunState } from '@canopy/desktop-shared/types';
import {
  workflowRunSubagentInput as sharedWorkflowRunSubagentInput,
  type WorkflowRunInputStatus,
} from '@canopy/ui-app/workflow-run';
import type { WorkflowRunLocation } from './workflow-run-launches';

export {
  WORKFLOW_RUN_RECENT_ACTIVITY_MS,
  hasLiveWorkflowProcess,
  terminalWorkflowRunStatus,
  workflowAgentInputState,
  workflowRunStatus,
  type WorkflowRunInputStatus,
} from '@canopy/ui-app/workflow-run';

/** Map a desktop run projection to the portable subagent tree input. */
export function workflowRunSubagentInput(
  location: Pick<WorkflowRunLocation, 'runId' | 'name' | 'launchedAt'>,
  state: WorkflowRunState | null,
  status: WorkflowRunInputStatus,
): WorkflowRunSubagentInput {
  return sharedWorkflowRunSubagentInput(
    location,
    state,
    status,
    getModelDisplayName,
  );
}
