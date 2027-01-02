export interface FastDiffStatsQueue {
  enqueue: (
    projectId: string,
    worktreeId: string,
    options?: FastDiffStatsEnqueueOptions,
  ) => void;
}

export interface FastDiffStatsEnqueueOptions {
  bypassFreshness?: boolean;
}

export interface FastDiffStatsQueueOptions {
  refresh: (projectId: string, worktreeId: string) => Promise<void>;
  now?: () => number;
  skipIfFreshMs?: number;
}

interface QueueEntry {
  projectId: string;
  worktreeId: string;
  bypassFreshness: boolean;
}

export function createFastDiffStatsQueue(
  options: FastDiffStatsQueueOptions,
): FastDiffStatsQueue {
  const {
    refresh,
    now = (): number => Date.now(),
    skipIfFreshMs = 1000,
  } = options;

  const queue: QueueEntry[] = [];
  const lastRefreshedAt = new Map<string, number>();
  let draining = false;

  const keyOf = (projectId: string, worktreeId: string): string =>
    `${projectId}/${worktreeId}`;

  const drain = async (): Promise<void> => {
    if (draining) return;
    draining = true;
    try {
      while (queue.length > 0) {
        const entry = queue.shift();
        if (!entry) break;
        const key = keyOf(entry.projectId, entry.worktreeId);
        const last = lastRefreshedAt.get(key);
        if (
          !entry.bypassFreshness &&
          last !== undefined &&
          now() - last <= skipIfFreshMs
        ) {
          continue;
        }
        try {
          await refresh(entry.projectId, entry.worktreeId);
          lastRefreshedAt.set(key, now());
        } catch {}
      }
    } finally {
      draining = false;
    }
  };

  return {
    enqueue: (projectId, worktreeId, enqueueOptions): void => {
      const key = keyOf(projectId, worktreeId);
      const existingIdx = queue.findIndex(
        (entry) => keyOf(entry.projectId, entry.worktreeId) === key,
      );
      const bypassFreshness =
        enqueueOptions?.bypassFreshness === true ||
        (existingIdx !== -1 && queue[existingIdx]?.bypassFreshness === true);
      if (existingIdx !== -1) {
        queue.splice(existingIdx, 1);
      }
      queue.unshift({ projectId, worktreeId, bypassFreshness });
      void drain();
    },
  };
}
