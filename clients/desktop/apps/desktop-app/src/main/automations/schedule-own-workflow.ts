import { ownedPipelineToChatAction } from '@canopy/desktop-shared/lib/chat-automation-conversion';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { Pipeline } from '@canopy/execution-engine/types/pipeline';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { ownedChatPipelineState, ownedPipelineId } from './owned-pipeline';
import { personsWorkflowHash } from './schedule-person-author';

export function runsSchedulesOwnMessage(
  activity: ScheduledActivity,
  pipeline: Pipeline,
): boolean {
  const { action } = activity;
  if (action.type !== 'worktree_pipeline') return false;
  const pipelineId = ownedPipelineId(activity);
  return (
    pipelineId !== undefined &&
    activity.personAuthor?.workflow === personsWorkflowHash(pipeline) &&
    ownedPipelineToChatAction(
      pipeline,
      action.inputs ?? {},
      isCoworkWorkspace,
      ownedChatPipelineState(action, pipelineId),
    ) !== null
  );
}
