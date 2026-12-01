import type { ScheduledActivity } from '@canopy/desktop-shared/types';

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
