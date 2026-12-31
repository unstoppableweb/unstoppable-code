import type { W5RecordUnservedReason } from './w5-file-store';
import { recordW5Work } from '@canopy/desktop-shared/node/work-counters';
import { logMainProcessWarn } from './main-process-logging';

const unservedCounts = new Map<string, number>();

export function recordW5RecordUnserved(
  operation: string,
  reason: W5RecordUnservedReason,
): void {
  const key = `${operation} ${reason}`;
  const count = (unservedCounts.get(key) ?? 0) + 1;
  unservedCounts.set(key, count);
  recordW5Work(`unserved.${operation}.${reason}`);
  if ((count & (count - 1)) === 0)
    logMainProcessWarn('W5 record port cannot serve a record', {
      operation,
      reason,
      count,
    });
}
