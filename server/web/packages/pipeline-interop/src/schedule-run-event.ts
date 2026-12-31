import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';

export type ScheduleRunEvent = 'dispatch' | 'workflow' | 'unsupported';

export function scheduleRunEvent(
  triggerTypes: readonly string[],
): ScheduleRunEvent {
  if (triggerTypes.includes('dispatch')) return 'dispatch';
  if (triggerTypes.includes('workflow')) return 'workflow';
  return 'unsupported';
}

export const SCHEDULE_TRIGGER_REQUIRED_MESSAGE =
  "This workflow has no Manual or Workflow trigger, so it can't run on a schedule.";

export const SCHEDULE_BOT_GROUP_MESSAGE = `This schedule adds its tasks to a sidebar group, which only ${ORCHESTRATOR_LABEL} tasks can join. Pick ${ORCHESTRATOR_LABEL} as its Bot.`;
