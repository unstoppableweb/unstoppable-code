// ---------------------------------------------------------------------------
// Wakes the streams following a cloud run (CAN-6214, plan CP-21).
//
// The run records notify `web_core_runs` with the run's operation id in the
// transaction that appends its events or changes its status, so the wake
// arrives once the change committed, on whichever pod follows the run. A
// poll interval covers a notification missed while the listener reconnects.
// ---------------------------------------------------------------------------

import 'server-only';
import { loggerFor } from '@/lib/logger';
import {
  ensureRealtimeListener,
  setWebCoreRunHandler,
} from '@/lib/realtime/pg-listener';

const log = loggerFor('web-core');

/** A missed notification costs at most this long. */
const POLL_MS = 5_000;

export interface CloudRunWatcher {
  /** Resolves on the run's next change, a poll interval, or `signal`. */
  next(signal: AbortSignal): Promise<void>;
  close(): void;
}

const watchers = new Map<string, Set<() => void>>();
let listening = false;

function listen(): void {
  if (listening) return;
  listening = true;
  setWebCoreRunHandler((operationId) => {
    watchers.get(operationId)?.forEach((wake) => wake());
  });
  ensureRealtimeListener().catch((error: unknown) => {
    // Polls only, until the next watcher tries again.
    listening = false;
    log.warn('cloud run listener unavailable', { error });
  });
}

/** Wakes this pod's streams of `operationId` without a notification. */
export function wakeCloudRun(operationId: string): void {
  watchers.get(operationId)?.forEach((wake) => wake());
}

/** Wakes `next` on the run's next recorded change, or after a poll interval. */
export function watchCloudRun(operationId: string): CloudRunWatcher {
  listen();
  const set = watchers.get(operationId) ?? new Set();
  watchers.set(operationId, set);
  let pending = false;
  let resolve: (() => void) | null = null;
  const wake = (): void => {
    pending = true;
    resolve?.();
  };
  set.add(wake);
  return {
    async next(signal) {
      if (!pending && !signal.aborted)
        await new Promise<void>((done) => {
          const timer = setTimeout(finish, POLL_MS);
          function finish(): void {
            clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            resolve = null;
            done();
          }
          resolve = finish;
          signal.addEventListener('abort', finish, { once: true });
        });
      pending = false;
    },
    close() {
      set.delete(wake);
      if (set.size === 0) watchers.delete(operationId);
    },
  };
}
