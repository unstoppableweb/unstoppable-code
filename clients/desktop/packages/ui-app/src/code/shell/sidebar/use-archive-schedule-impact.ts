import { useEffect, useState } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import type { ArchiveScheduleImpact } from '@canopy/protocol/automations';

type ArchiveScheduleReader = NonNullable<CanopyClient['archiveScheduleImpact']>;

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
