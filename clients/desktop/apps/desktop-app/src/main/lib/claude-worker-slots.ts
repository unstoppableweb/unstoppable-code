/**
 * CAN-9909 B4 Batch 2: one "Maximum concurrent workers" budget across the two
 * Claude worker queues of the mixed rollout. Retained Electron workers and
 * daemon-routed helpers each have their own queue; this ledger makes their
 * sum respect the shared preference:
 * - a daemon-routed helper holds a slot from staging until it settles, and
 *   only takes one while `legacyActive + daemonActive < limit`;
 * - the retained queue's limit is reduced by the daemon helpers holding slots,
 *   and is re-pumped whenever a daemon slot frees.
 * Unconfigured (tests, hosts without the retained queue) slots are free.
 */

export interface ClaudeWorkerSlotHost {
  /** The shared preference limit. */
  readonly limit: () => Promise<number>;
  /** Retained Electron workers currently holding a run slot. */
  readonly legacyActive: () => number;
  /** Called after a daemon slot frees, so the retained queue can pump. */
  readonly onDaemonSlotReleased: () => void;
}

const SLOT_POLL_MS = 250;

let host: ClaudeWorkerSlotHost | undefined;
let daemonActive = 0;

export function configureClaudeWorkerSlots(
  next: ClaudeWorkerSlotHost | undefined,
): void {
  host = next;
}

/** Daemon-routed helpers currently holding a slot. */
export function daemonClaudeWorkerSlotsInUse(): number {
  return daemonActive;
}

/** The retained queue's share of the shared limit. */
export function legacyClaudeWorkerLimit(sharedLimit: number): number {
  return Math.max(0, sharedLimit - daemonActive);
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : new DOMException('This operation was aborted', 'AbortError');
}

/**
 * Waits for a shared slot, then holds it until the returned release runs
 * (idempotent). Rejects if `signal` aborts while waiting.
 */
export async function acquireDaemonClaudeWorkerSlot(
  signal?: AbortSignal,
): Promise<() => void> {
  for (;;) {
    if (signal?.aborted) throw abortError(signal);
    const current = host;
    if (!current) break;
    let limit: number;
    try {
      limit = await current.limit();
    } catch {
      limit = 1;
    }
    if (signal?.aborted) throw abortError(signal);
    if (current.legacyActive() + daemonActive < Math.max(1, limit)) break;
    await new Promise<void>((resolveWait) => {
      const timer = setTimeout(done, SLOT_POLL_MS);
      function done(): void {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolveWait();
      }
      signal?.addEventListener('abort', done, { once: true });
    });
  }
  daemonActive += 1;
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    daemonActive = Math.max(0, daemonActive - 1);
    try {
      host?.onDaemonSlotReleased();
    } catch {
      // The retained queue re-pumps on its own next event.
    }
  };
}
