// ---------------------------------------------------------------------------
// What the Slack worker's two consumers share (CAN-7608): one session pool and
// the abortable sleep. A reply wait and a dispatch for the same account and
// computer share one pooled session; each releases only its own lease.
// Shutdown closes the pool once, for both consumers.
// ---------------------------------------------------------------------------

import 'server-only';
import { createSlackWorkerSessionPool } from '@/lib/mcp-server/remotes/direct/runtime';
import type { HostedSessionPool } from '@/lib/mcp-server/remotes/direct/session-pool';

/** Resolves after `ms`, or at once when `signal` fires. */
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
  /**
   * Closes the worker's sessions and waits for their lease releases (DB
   * writes); shutdown runs it before disconnecting the database.
   */
  closeSessions(): Promise<void>;
}

/** The worker's one session pool. */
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
