import { scheduleRunEvent } from '@canopy/pipeline-interop/schedule-run-event';

// One copy, shared with the shared Bot install gate (CAN-9550).
export {
  scheduleRunEvent,
  type ScheduleRunEvent,
} from '@canopy/pipeline-interop/schedule-run-event';

/** Whether a schedule may target a definition with these triggers. */
export function schedulableTriggerTypes(
  triggerTypes: readonly string[],
): boolean {
  return scheduleRunEvent(triggerTypes) !== 'unsupported';
}

/** Whether a definition runs its schedules as `workflow`. */
export function isWorkflowOnlyTriggerTypes(
  triggerTypes: readonly string[],
): boolean {
  return scheduleRunEvent(triggerTypes) === 'workflow';
}

/**
 * Why a schedule can't run a definition with these triggers (CAN-8150):
 * `no_trigger` when it declares neither Manual nor Workflow, which no
 * schedule may run; `manual_missing` when the schedule needs Manual
 * (`dispatch`), as an agent's schedule and an agent's Run now do, and the
 * definition lacks it. The one rule the run-time refusal and the schedule
 * lists both apply, so a list never shows as running what a fire skips.
 */
export type ScheduleTriggerStop = 'manual_missing' | 'no_trigger';

export function scheduleTriggerStop(
  triggerTypes: readonly string[],
  needsManual: boolean,
): ScheduleTriggerStop | undefined {
  const event = scheduleRunEvent(triggerTypes);
  if (event === 'unsupported') return 'no_trigger';
  return event !== 'dispatch' && needsManual ? 'manual_missing' : undefined;
}
