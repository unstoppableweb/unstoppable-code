import 'server-only';
import { loggerFor } from '@/lib/logger';
import {
  ensureRealtimeListener,
  setWebCoreRunHandler,
} from '@/lib/realtime/pg-listener';

const log = loggerFor('web-core');

const POLL_MS = 5_000;

export interface CloudRunWatcher {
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
    listening = false;
    log.warn('cloud run listener unavailable', { error });
  });
}

export function wakeCloudRun(operationId: string): void {
  watchers.get(operationId)?.forEach((wake) => wake());
}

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
