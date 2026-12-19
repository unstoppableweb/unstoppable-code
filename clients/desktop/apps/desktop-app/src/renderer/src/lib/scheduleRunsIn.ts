import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import { BOT_SCHEDULES_COPY } from '@canopy/ui-app/bots';

/**
 * Where a schedule runs, as far as is known. Its next runs are listed only
 * for this computer, whose scheduler they come from.
 */
export type ScheduleRunsIn =
  | { readonly kind: 'local' }
  | { readonly kind: 'cloud'; readonly timeZone?: string }
  | { readonly kind: 'unknown' };

/**
 * Where a schedule runs: its record's `executionLocation`, absent meaning
 * this computer, as one not saved yet is. Unknown while a move between
 * them is in flight, never assumed to be this computer.
 */
export function scheduleRunsIn(
  activity: ScheduledActivity | null | undefined,
  moving = false,
): ScheduleRunsIn {
  if (moving) return { kind: 'unknown' };
  if (activity === null || activity === undefined) return { kind: 'local' };
  if (activity.executionLocation === 'cloud') {
    // The zone comes with the cloud record, which may not have loaded.
    const timeZone = activity.cloudRecord?.trigger.timeZone;
    return timeZone === undefined
      ? { kind: 'cloud' }
      : { kind: 'cloud', timeZone };
  }
  return activity.executionLocation === undefined ||
    activity.executionLocation === 'local'
    ? { kind: 'local' }
    : { kind: 'unknown' };
}

/**
 * Which zone a repeating schedule's times are in, said under its fields:
 * this computer's (named when `computerTimeZone` is given), the cloud's, or
 * not yet known while it moves.
 */
export function scheduleTimeZoneNote(
  runsIn: ScheduleRunsIn,
  computerTimeZone?: string,
): string {
  if (runsIn.kind === 'local')
    return computerTimeZone === undefined || computerTimeZone === ''
      ? 'Times are in this computer’s time zone.'
      : BOT_SCHEDULES_COPY.timeZone(computerTimeZone);
  if (runsIn.kind === 'unknown')
    return 'Next runs show once its location is known.';
  return runsIn.timeZone === undefined
    ? 'Runs in the cloud. The cloud sets its time zone and next runs.'
    : `Times are in ${runsIn.timeZone}, where the cloud runs it. The cloud sets its next runs.`;
}
