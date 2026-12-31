import { MEMORY_SYNC_RETENTION } from '@canopy/protocol/memory-sync';

const DAY_MS = 24 * 60 * 60 * 1000;

export function memoryRetentionCutoff(now: Date): Date {
  return new Date(now.getTime() - MEMORY_SYNC_RETENTION.historyDays * DAY_MS);
}

export function memoryRetentionFloor(input: {
  readonly currentRevision: number;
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
