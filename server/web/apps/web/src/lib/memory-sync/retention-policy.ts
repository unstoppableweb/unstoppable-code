import { MEMORY_SYNC_RETENTION } from '@canopy/protocol/memory-sync';

/*
 * D19 retention (contract section 14.2): history keeps the last 100
 * revisions or 180 days, whichever keeps more, and closed notes the same
 * window.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export function memoryRetentionCutoff(now: Date): Date {
  return new Date(now.getTime() - MEMORY_SYNC_RETENTION.historyDays * DAY_MS);
}

/**
 * The oldest revision retention keeps. Revision r stays when
 * r > current − 100 or it was committed since the cutoff; every revision
 * above the oldest one kept stays too, so kept history is contiguous and
 * any kept revision can be rebuilt from the versions retention leaves.
 */
export function memoryRetentionFloor(input: {
  readonly currentRevision: number;
  /** The lowest revision committed at or after the cutoff, if any. */
  readonly oldestRecentRevision: number | null;
}): number {
  const lastKept = Math.max(
    input.currentRevision - MEMORY_SYNC_RETENTION.revisionsKept + 1,
    1,
  );
  return input.oldestRecentRevision === null
    ? lastKept
    : Math.min(lastKept, input.oldestRecentRevision);
}
