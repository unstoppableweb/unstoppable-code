import type { BotWorkflowTargetEntry } from '@canopy/app-state/bots';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { WorkflowTarget } from '@canopy/pipeline-interop/workflow-target';

/**
 * The schedules the workflows-by-Bot feed counts (BOTS-15), each with where
 * it runs. A workflow page's schedules share its key, as they share one
 * Library row; any other schedule is a workflow of its own.
 */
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
