import 'server-only';
import { createSlackWorkerSessionPool } from '@/lib/mcp-server/remotes/direct/runtime';
import type { HostedSessionPool } from '@/lib/mcp-server/remotes/direct/session-pool';

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface SlackWorkerSessions {
  readonly pool: HostedSessionPool;
  closeSessions(): Promise<void>;
}

export function createSlackWorkerSessions(): SlackWorkerSessions {
  const pool = createSlackWorkerSessionPool();
  return {
    pool,
    closeSessions: async () => {
      pool.closeAll();
      await pool.drain();
    },
  };
}
