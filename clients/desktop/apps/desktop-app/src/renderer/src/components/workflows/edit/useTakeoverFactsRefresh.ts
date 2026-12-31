import { useEffect, useRef } from 'react';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';

export interface TakeoverFactsInput {
  readonly workflow: { readonly id: string; readonly revision: number } | null;
  readonly listedRevision: number | undefined;
  readonly offered: boolean;
  readonly records: readonly Pick<ScheduledActivity, 'id' | 'agentAuthor'>[];
  readonly refresh: () => void;
}

export function useTakeoverFactsRefresh({
  workflow,
  listedRevision,
  offered,
  records,
  refresh,
}: TakeoverFactsInput): void {
  const agentSchedules = records
    .flatMap(({ id, agentAuthor }) =>
      agentAuthor === undefined ? [] : [`${id}:${agentAuthor.recordedAt}`],
    )
    .sort()
    .join(' ');
  const id = workflow?.id;
  const revision = workflow?.revision;
  const seen = useRef<{ id: string; agentSchedules: string } | null>(null);
  const asked = useRef<string | null>(null);
  useEffect(() => {
    if (id === undefined || revision === undefined) return;
    const previous = seen.current?.id === id ? seen.current : null;
    seen.current = { id, agentSchedules };
    const schedulesChanged =
      previous === null
        ? agentSchedules !== '' && !offered
        : previous.agentSchedules !== agentSchedules;
    const stale =
      listedRevision !== undefined && revision > listedRevision
        ? `${id}:${String(revision)}:${String(listedRevision)}`
        : null;
    const staleUnasked = stale !== null && asked.current !== stale;
    if (staleUnasked) asked.current = stale;
    if (schedulesChanged || staleUnasked) refresh();
  }, [agentSchedules, id, listedRevision, offered, refresh, revision]);
}
