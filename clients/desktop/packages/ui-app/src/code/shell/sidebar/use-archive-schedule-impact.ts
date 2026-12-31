import { useEffect, useState } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import type { ArchiveScheduleImpact } from '@canopy/protocol/automations';

type ArchiveScheduleReader = NonNullable<CanopyClient['archiveScheduleImpact']>;

/**
 * The schedules removing a task would break, read while its removal
 * confirmation is open. `checking` holds from the first render until the
 * read settles, so Confirm is never briefly enabled, and each opening of
 * the confirmation reads again. A host without the
 * read, or a failed read, reports none: the warning never blocks a removal.
 */
export function useArchiveScheduleImpact(
  reader: ArchiveScheduleReader | undefined,
  projectId: string | undefined,
  worktreeId: string | undefined,
): { schedules: readonly ArchiveScheduleImpact[]; checking: boolean } {
  const key =
    reader !== undefined &&
    projectId !== undefined &&
    worktreeId !== undefined &&
    reader.supports(projectId)
      ? JSON.stringify([projectId, worktreeId])
      : null;
  // Keyed by the target and the read that served it: a read that goes away
  // or changes leaves no stale result behind.
  const [result, setResult] = useState<{
    readonly key: string;
    readonly reader: ArchiveScheduleReader;
    readonly schedules: readonly ArchiveScheduleImpact[];
  }>();
  useEffect(() => {
    if (
      key === null ||
      reader === undefined ||
      projectId === undefined ||
      worktreeId === undefined
    )
      return;
    let current = true;
    void reader.list({ projectId, worktreeId }).then(
      (schedules) => {
        if (current) setResult({ key, reader, schedules });
      },
      () => {
        if (current) setResult({ key, reader, schedules: [] });
      },
    );
    return (): void => {
      current = false;
      // Closing the confirmation drops its result: the next one reads
      // afresh and holds Confirm until it settles.
      setResult(undefined);
    };
  }, [key, reader, projectId, worktreeId]);
  const settled =
    result !== undefined && result.key === key && result.reader === reader;
  return {
    schedules: settled ? result.schedules : [],
    checking: key !== null && !settled,
  };
}
