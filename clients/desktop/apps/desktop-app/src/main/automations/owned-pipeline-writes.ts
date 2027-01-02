import {
  CHAT_AUTOMATION_JOB,
  sharedConnectionWritesFromInputs,
} from '@canopy/desktop-shared/lib/chat-automation-conversion';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import { ownedPipelineId } from './owned-pipeline';
import {
  CHAT_AUTOMATION_SEND_STEP,
  type OwnedPipelineSendCaller,
} from './owned-pipeline-package';

export function ownedPipelineSharedConnectionWrites(
  activity: Pick<ScheduledActivity, 'id' | 'action'>,
  pipelineId: string,
): Record<string, string[]> | undefined {
  const { action } = activity;
  if (
    action.type !== 'worktree_pipeline' ||
    ownedPipelineId(activity) !== pipelineId
  )
    return undefined;
  return sharedConnectionWritesFromInputs(action.inputs);
}

export async function ownedPipelineSendSharedConnectionWrites(
  caller: OwnedPipelineSendCaller,
): Promise<Record<string, string[]> | undefined> {
  const { initiator } = caller;
  if (
    initiator?.kind !== 'automation' ||
    caller.jobId !== CHAT_AUTOMATION_JOB ||
    caller.stepId !== CHAT_AUTOMATION_SEND_STEP ||
    caller.childId !== undefined ||
    caller.pipelineId === undefined
  )
    return undefined;
  const { getAutomationsService } = await import('./service');
  const activity =
    await getAutomationsService().findActivityForBackgroundAuthorization(
      initiator.automationId,
    );
  return activity === undefined
    ? undefined
    : ownedPipelineSharedConnectionWrites(activity, caller.pipelineId);
}

export async function ownedPipelineSendArtifactRepublishAutomationId(
  caller: OwnedPipelineSendCaller,
): Promise<string | undefined> {
  const { initiator } = caller;
  if (
    initiator?.kind !== 'automation' ||
    caller.jobId !== CHAT_AUTOMATION_JOB ||
    caller.stepId !== CHAT_AUTOMATION_SEND_STEP ||
    caller.childId !== undefined ||
    caller.pipelineId === undefined
  )
    return undefined;
  const { getAutomationsService } = await import('./service');
  const activity =
    await getAutomationsService().findActivityForBackgroundAuthorization(
      initiator.automationId,
    );
  return activity !== undefined &&
    activity.artifactRepublish !== undefined &&
    ownedPipelineId(activity) === caller.pipelineId
    ? activity.id
    : undefined;
}
