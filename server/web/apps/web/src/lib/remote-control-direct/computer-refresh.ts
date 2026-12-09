// ---------------------------------------------------------------------------
// How often the web re-reads a directly controlled computer.
//
// Each re-read of a computer's session snapshot is a full sidebar read on its
// main process. Reading on every change notice, for every worktree a tab had
// opened, kept that process busy for as long as the tab was open
// (2026-12-07). The mobile app waits for a quiet period the same way.
// ---------------------------------------------------------------------------

/** How long a computer's change notices must stop before it is read again. */
export const COMPUTER_CHANGE_QUIET_MS = 1_000;
/** The longest a burst of change notices may hold off that read. */
export const COMPUTER_CHANGE_MAX_WAIT_MS = 4_000;
/**
 * How many worktrees a change notice that names no worktree re-reads: the
 * ones asked for most recently. A notice that names its worktree always
 * re-reads that worktree.
 */
export const MAX_UNSCOPED_REFRESHED_WORKTREES = 4;
/**
 * How long a worktree read may hold its read slot. The transport rejects
 * pending reads when the session closes but sets no deadline of its own, so a
 * read stuck on the computer would otherwise block that worktree's refreshes
 * for the rest of the session. Well above a normal read; a late result is
 * dropped, and the computer may briefly run the old read and the next one.
 */
export const WORKTREE_READ_TIMEOUT_MS = 30_000;

export interface QuietRefresh {
  /** Asks for a refresh once the burst this request belongs to is quiet. */
  readonly request: () => void;
  /** Drops a pending refresh. */
  readonly cancel: () => void;
}

/**
 * Turns a burst of change notices into one re-read: `refresh` runs once
 * requests have stopped for `quietMs`, and no later than `maxWaitMs` after
 * the first request of the burst, so a computer that keeps announcing
 * changes (a streaming chat, a running workflow) is still read now and then.
 */
export function createQuietRefresh(
  refresh: () => void,
  options: { readonly quietMs: number; readonly maxWaitMs: number },
): QuietRefresh {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let burstStartedAt: number | null = null;
  const cancel = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    burstStartedAt = null;
  };
  const request = (): void => {
    const now = performance.now();
    burstStartedAt ??= now;
    if (timer !== null) clearTimeout(timer);
    const delayMs = Math.min(
      options.quietMs,
      burstStartedAt + options.maxWaitMs - now,
    );
    timer = setTimeout(
      () => {
        timer = null;
        burstStartedAt = null;
        refresh();
      },
      Math.max(0, delayMs),
    );
  };
  return { request, cancel };
}

/**
 * Records `key` as the most recently asked-for worktree and drops the oldest
 * past {@link MAX_UNSCOPED_REFRESHED_WORKTREES}. A Map keeps insertion order,
 * so re-adding a key moves it to the end.
 */
export function rememberRecentWorktree<T>(
  recent: Map<string, T>,
  key: string,
  worktree: T,
): void {
  recent.delete(key);
  recent.set(key, worktree);
  for (const oldest of recent.keys()) {
    if (recent.size <= MAX_UNSCOPED_REFRESHED_WORKTREES) break;
    recent.delete(oldest);
  }
}

/** Rejects after `ms`; the read keeps running and its result is dropped. */
export function withReadTimeout<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('The worktree read timed out.')),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
