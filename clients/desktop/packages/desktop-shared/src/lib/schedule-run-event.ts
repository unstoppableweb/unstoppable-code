import { scheduleRunEvent } from '@canopy/pipeline-interop/schedule-run-event';

export {
  scheduleRunEvent,
  type ScheduleRunEvent,
} from '@canopy/pipeline-interop/schedule-run-event';

export function isWorkflowOnlyTriggerTypes(
  triggerTypes: readonly string[],
): boolean {
  return scheduleRunEvent(triggerTypes) === 'workflow';
}

export type ScheduleTriggerStop = 'manual_missing' | 'no_trigger';

export function scheduleTriggerStop(
  triggerTypes: readonly string[],
  needsManual: boolean,
): ScheduleTriggerStop | undefined {
  const event = scheduleRunEvent(triggerTypes);
  if (event === 'unsupported') return 'no_trigger';
  return event !== 'dispatch' && needsManual ? 'manual_missing' : undefined;
}
