import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import { BOT_SCHEDULES_COPY } from '@canopy/ui-app/bots';

export type ScheduleRunsIn =
  | { readonly kind: 'local' }
  | { readonly kind: 'cloud'; readonly timeZone?: string }
  | { readonly kind: 'unknown' };

export function scheduleRunsIn(
  activity: ScheduledActivity | null | undefined,
  moving = false,
): ScheduleRunsIn {
  if (moving) return { kind: 'unknown' };
  if (activity === null || activity === undefined) return { kind: 'local' };
  if (activity.executionLocation === 'cloud') {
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
