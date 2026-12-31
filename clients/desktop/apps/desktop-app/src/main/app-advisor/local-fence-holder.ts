import { AsyncLocalStorage } from 'node:async_hooks';

/** One operation's hold on the local watcher scope fences it raises. */
export class LocalFenceHolder {
  active = true;
  private readonly cleanups: Array<() => void> = [];

  /** Registers a cleanup callback to run when this holder exits. */
  onRelease(cleanup: () => void): boolean {
    if (!this.active) return false;
    this.cleanups.push(cleanup);
    return true;
  }

  /** Marks the holder inactive and runs registered cleanups in LIFO order. */
  release(): void {
    this.active = false;
    while (this.cleanups.length > 0) {
      const cleanup = this.cleanups.pop();
      try {
        cleanup?.();
      } catch {
        // Cleanup callbacks must not mask the operation outcome.
      }
    }
  }
}

const UNSCOPED_HOLDER = new LocalFenceHolder();
const holderContext = new AsyncLocalStorage<LocalFenceHolder>();

/**
 * Runs `operation` as one scope fence holder (CAN-4989): its own nested
 * fences, releases and commits share the holder, and a release by another
 * holder of the same scope key leaves its cancellations in place. Nested
 * calls join the enclosing holder while it runs; work it leaves behind, such
 * as a timer or listener, starts a holder of its own.
 */
export async function runAsLocalFenceHolder<T>(
  operation: () => Promise<T>,
): Promise<T> {
  if (holderContext.getStore()?.active) return operation();
  const holder = new LocalFenceHolder();
  try {
    return await holderContext.run(holder, operation);
  } finally {
    holder.release();
  }
}

/**
 * Runs `operation` as `holder`, which outlives it (CAN-9912 D3-2): a holder
 * held across a process runs each of its requests here and is released by
 * its owner, never by the operation's end.
 */
export function runInLocalFenceHolder<T>(
  holder: LocalFenceHolder,
  operation: () => Promise<T>,
): Promise<T> {
  return holderContext.run(holder, operation);
}

/**
 * Defers a cleanup callback until the enclosing {@link runAsLocalFenceHolder}
 * exits. Returns `true` when attached to an active scoped holder, or `false`
 * when no scoped holder is active (so the caller should release immediately).
 */
export function deferUntilLocalFenceHolderEnds(cleanup: () => void): boolean {
  const holder = holderContext.getStore();
  if (!holder || !holder.active) return false;
  return holder.onRelease(cleanup);
}

/**
 * The running operation's holder, which its leftover work keeps so a late
 * release still matches its fence. Callers outside any holder share one, as
 * every fence did before CAN-4989.
 */
export function currentLocalFenceHolder(): LocalFenceHolder {
  return holderContext.getStore() ?? UNSCOPED_HOLDER;
}
