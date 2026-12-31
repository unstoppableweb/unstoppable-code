export const COMPUTER_CHANGE_QUIET_MS = 1_000;
export const COMPUTER_CHANGE_MAX_WAIT_MS = 4_000;
export const MAX_UNSCOPED_REFRESHED_WORKTREES = 4;
export const WORKTREE_READ_TIMEOUT_MS = 30_000;

export interface QuietRefresh {
  readonly request: () => void;
  readonly cancel: () => void;
}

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
