import type { BotWorkflowTargetEntry } from '@canopy/app-state/bots';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { WorkflowTarget } from '@canopy/pipeline-interop/workflow-target';

export function botWorkflowTargetEntries(
  activities: readonly Pick<ScheduledActivity, 'id' | 'workflowSchedule'>[],
  targets: ReadonlyMap<string, WorkflowTarget>,
): BotWorkflowTargetEntry[] {
  return activities.map((activity) => {
    const pipelineId = activity.workflowSchedule?.pipelineId;
    return {
      workflowKey:
        pipelineId === undefined
          ? `automation:${activity.id}`
          : `workflow:${pipelineId}`,
      target: targets.get(activity.id),
    };
  });
}
