/**
 * The "Added by" line of a schedule that runs no local user workflow
 * (CAN-7409, BOTS-17): main reads who made the record from its own history
 * and sends only that, never the history itself, on the windows' list. A
 * workflow's schedules show the line from their Workflow page's History.
 */
import {
  workflowProvenanceMaker,
  type WorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';
import type {
  AutomationsListResponse,
  ScheduledActivity,
  ScheduledActivityAddedBy,
} from '@canopy/desktop-shared/types';

/**
 * Who made the record, as the line names them; `undefined` when the app
 * itself did (an install, a conversion, the start of the log) or no maker
 * is known.
 */
export function scheduleAddedBy(
  log: WorkflowProvenanceLog | undefined,
): ScheduledActivityAddedBy | undefined {
  const maker = workflowProvenanceMaker(log);
  switch (maker?.kind) {
    case undefined:
    case 'system':
      return undefined;
    case 'person':
      return { kind: 'person' };
    case 'bot':
      return { kind: 'bot', botId: maker.botId };
    case 'agent':
    case 'workflow_assistant':
      return { kind: 'agent', projectId: maker.chat.projectId };
    case 'web_mcp':
      return { kind: 'agent' };
  }
}

/**
 * The windows' list with each record's `addedBy`, read by ID from the stored
 * records. A record's own `addedBy` is always replaced, and a workflow's
 * schedule (one with `workflowSchedule`) gets none.
 */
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
