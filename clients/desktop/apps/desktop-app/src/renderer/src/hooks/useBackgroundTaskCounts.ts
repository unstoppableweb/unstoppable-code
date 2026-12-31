import { useEffect, useMemo } from 'react';
import { useShallow } from 'zustand/shallow';
import {
  selectDelegationCountsByWorktree,
  useDelegationActivityStore,
} from '@/stores/delegationActivityStore';
import {
  selectLiveTaskCountsByWorktree,
  useLiveBackgroundTaskStore,
  type LiveBackgroundTaskWorktreeTarget,
} from '@/stores/liveBackgroundTaskStore';

const ID_SEPARATOR = '\u0000';
const TARGET_SEPARATOR = '\u0001';

export function useLiveTaskSnapshots(
  targets: readonly LiveBackgroundTaskWorktreeTarget[],
): void {
  const targetList = targets
    .map(({ projectId, worktreeId }) => projectId + ID_SEPARATOR + worktreeId)
    .join(TARGET_SEPARATOR);
  useEffect(() => {
    if (targetList === '') return;
    void useLiveBackgroundTaskStore.getState().ensureWorktreesHydrated(
      targetList.split(TARGET_SEPARATOR).map((target) => {
        const [projectId = '', worktreeId = ''] = target.split(ID_SEPARATOR);
        return { projectId, worktreeId };
      }),
    );
  }, [targetList]);
}

export function useBackgroundTaskCounts(
  projectId: string,
  worktreeIds: readonly string[],
): Readonly<Record<string, number>> {
  useLiveTaskSnapshots(
    worktreeIds.map((worktreeId) => ({ projectId, worktreeId })),
  );
  const delegations = useDelegationActivityStore(
    useShallow((state) => selectDelegationCountsByWorktree(state, projectId)),
  );
  const tasks = useLiveBackgroundTaskStore(
    useShallow((state) => selectLiveTaskCountsByWorktree(state, projectId)),
  );
  return useMemo(() => {
    const counts: Record<string, number> = { ...delegations };
    for (const [worktreeId, count] of Object.entries(tasks)) {
      counts[worktreeId] = (counts[worktreeId] ?? 0) + count;
    }
    return counts;
  }, [delegations, tasks]);
}
