import { scheduleAddedBy } from '@canopy/core-runtime/node/automation/manage-policy';
import type {
  AutomationsListResponse,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';

export function withScheduleAddedBy(
  snapshot: AutomationsListResponse,
  stored: readonly ScheduledActivity[],
): AutomationsListResponse {
  const logs = new Map(
    stored.map((activity) => [activity.id, activity.workflowProvenance]),
  );
  return {
    ...snapshot,
    activities: snapshot.activities.map((listed) => {
      const { addedBy: stale, ...activity } = listed;
      void stale;
      if (activity.workflowSchedule !== undefined) return activity;
      const addedBy = scheduleAddedBy(logs.get(activity.id));
      return addedBy ? { ...activity, addedBy } : activity;
    }),
  };
}
