export const IDLE_FLUSH_TIMEOUT_MS = 200;

export type IdleHandle = number | ReturnType<typeof setTimeout>;

export function scheduleIdle(cb: () => void): IdleHandle {
  if (typeof requestIdleCallback === 'function') {
    return requestIdleCallback(cb, { timeout: IDLE_FLUSH_TIMEOUT_MS });
  }
  return setTimeout(cb, 0);
}

export function cancelIdle(id: IdleHandle): void {
  if (typeof id === 'number' && typeof cancelIdleCallback === 'function') {
    cancelIdleCallback(id);
    return;
  }
  clearTimeout(id);
}

export interface IdleOutputBuffer<Item> {
  push: (item: Item) => void;
  removeWorktree: (worktreeKey: string) => void;
  flush: () => void;
}

export function createIdleOutputBuffer<Item>({
  getWorktreeKey,
  flushBatch,
  minFlushIntervalMs = 0,
}: {
  getWorktreeKey: (item: Item) => string;
  flushBatch: (batch: Item[]) => void;
  minFlushIntervalMs?: number;
}): IdleOutputBuffer<Item> {
  let pendingOutputs: Item[] = [];
  let cancelPending: (() => void) | null = null;
  let lastDrainAt = 0;

  const drain = (): void => {
    cancelPending = null;
    lastDrainAt = Date.now();
    const batch = pendingOutputs;
    pendingOutputs = [];
    if (batch.length === 0) return;
    flushBatch(batch);
  };

  const schedule = (): void => {
    if (minFlushIntervalMs <= 0) {
      const handle = scheduleIdle(drain);
      cancelPending = (): void => cancelIdle(handle);
      return;
    }
    const sinceLast = Date.now() - lastDrainAt;
    const wait = Math.max(0, minFlushIntervalMs - sinceLast);
    const handle = setTimeout(drain, wait);
    cancelPending = (): void => clearTimeout(handle);
  };

  return {
    push: (item): void => {
      pendingOutputs.push(item);
      if (cancelPending === null) {
        schedule();
      }
    },
    removeWorktree: (worktreeKey): void => {
      if (cancelPending !== null) {
        cancelPending();
        cancelPending = null;
      }

      pendingOutputs = pendingOutputs.filter(
        (item) => getWorktreeKey(item) !== worktreeKey,
      );

      if (pendingOutputs.length > 0) {
        schedule();
      }
    },
    flush: (): void => {
      if (cancelPending !== null) {
        cancelPending();
        cancelPending = null;
      }
      drain();
    },
  };
}

export function applyBatchToRunsMap<
  Item,
  RunState extends { outputLines: string[]; status: string },
>(
  runs: Record<string, Record<string, RunState>>,
  batch: ReadonlyArray<Item>,
  helpers: {
    getKey: (item: Item) => {
      worktreeKey: string;
      runKey: string;
      lines: string[];
    };
    createRun: (
      item: Item,
      outputLines: string[],
      newLines: string[],
    ) => RunState;
    updateRun: (
      run: RunState,
      outputLines: string[],
      newLines: string[],
    ) => RunState;
    maxOutputLines: number;
  },
): Record<string, Record<string, RunState>> {
  const nextRuns = { ...runs };
  for (const item of batch) {
    const { worktreeKey: wk, runKey, lines } = helpers.getKey(item);
    const worktreeRuns = nextRuns[wk] ?? {};
    const existing = worktreeRuns[runKey];
    const currentLines = existing?.outputLines ?? [];
    const merged = [...currentLines, ...lines];
    const capped =
      merged.length > helpers.maxOutputLines
        ? merged.slice(merged.length - helpers.maxOutputLines)
        : merged;

    nextRuns[wk] = {
      ...worktreeRuns,
      [runKey]: existing
        ? helpers.updateRun(existing, capped, lines)
        : helpers.createRun(item, capped, lines),
    };
  }
  return nextRuns;
}
