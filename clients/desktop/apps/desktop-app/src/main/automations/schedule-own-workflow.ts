import { ownedPipelineToChatAction } from '@canopy/desktop-shared/lib/chat-automation-conversion';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { Pipeline } from '@canopy/execution-engine/types/pipeline';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { ownedChatPipelineState, ownedPipelineId } from './owned-pipeline';
import { isPersonsSchedule, onlyPersonWrote } from './schedule-maker';
import { personsWorkflowHash } from './schedule-person-author';
import {
  isSharedByOtherSchedules,
  userPipelineMetadata,
} from './workflow-schedules';

function isPersonsWorkflow(
  activity: ScheduledActivity,
  pipelineId: string,
  pipeline: Pipeline,
  schedules: readonly ScheduledActivity[] | undefined,
): boolean {
  if (activity.personAuthor)
    return activity.personAuthor.workflow === personsWorkflowHash(pipeline);
  if (
    !schedules ||
    !isPersonsSchedule(activity) ||
    isSharedByOtherSchedules(schedules, activity, pipelineId)
  )
    return false;
  const { agentAuthor, workflowProvenance } = userPipelineMetadata(pipelineId);
  return agentAuthor === undefined && onlyPersonWrote(workflowProvenance);
}

export function runsSchedulesOwnMessage(
  activity: ScheduledActivity,
  pipeline: Pipeline,
  schedules?: readonly ScheduledActivity[],
): boolean {
  const { action } = activity;
  if (action.type !== 'worktree_pipeline') return false;
  const pipelineId = ownedPipelineId(activity);
  return (
    pipelineId !== undefined &&
    isPersonsWorkflow(activity, pipelineId, pipeline, schedules) &&
    ownedPipelineToChatAction(
      pipeline,
      action.inputs ?? {},
      isCoworkWorkspace,
      ownedChatPipelineState(action, pipelineId),
    ) !== null
  );
}
