import { AgentPortError, type CloudRunAccess } from '@canopy/agent-actions';
import { CoreCoworkRequestError } from '@canopy/app-state/core-cowork/invoker';
import { requestCloud } from '@canopy/app-state/cloud-pipeline-runs/request';
import {
  cloudPipelineRunsAgentInvoker,
  readPipelineCloudRunsAvailability,
} from '../pipelines/cloud-pipeline-runs';
import { agentPipelineOwnerContext } from '../pipelines/pipeline-owner-policy';

export async function cloudRunsAvailable(): Promise<boolean> {
  return (await readPipelineCloudRunsAvailability()).pipelineCloudRuns;
}

export const CLOUD_RUNS_UNAVAILABLE_MESSAGE =
  "Cloud runs aren't available right now: log in, or try again later.";

export async function desktopCloudRunAccess(chat: {
  projectId: string;
  worktreeId: string;
}): Promise<CloudRunAccess> {
  const owner = await agentPipelineOwnerContext(chat);
  if ('refusal' in owner)
    throw new AgentPortError('owner_context_unavailable', owner.refusal);
  const invoker = cloudPipelineRunsAgentInvoker();
  return {
    call: (method, params, result) =>
      requestCloud(invoker, method, params, result),
    payloadOf: (error) =>
      error instanceof CoreCoworkRequestError ? error.payload : null,
    owner: owner.owner,
    reaches: (view) => (view.execution.owner ?? 'personal') === owner.owner,
    notFoundMessage: (executionId) =>
      `No workflow run this chat can reach has the id ${executionId}.`,
  };
}
