import type { ResolvedRemote } from '../../remotes/types';
import type { ToolError } from '../../tool-errors';
import { openDirectSession } from './target';

/** Why a direct wait woke. */
export type DirectTaskChange = 'changed' | 'timeout' | 'closed' | 'aborted';

/**
 * Change signals for one task on a directly reached computer: its chat events
 * and the session snapshot going stale (turn start and end, queue changes).
 * Signals that arrive between waits are kept, so a change during a read is
 * never missed.
 */
export interface DirectTaskChanges {
  /**
   * Resolves `changed` at once when a signal arrived since the last call,
   * else on the next signal, `timeout` after `ms`, `closed` when the session
   * ends and `aborted` when `signal` aborts. Never polls.
   */
  next(ms: number, signal?: AbortSignal): Promise<DirectTaskChange>;
  /** Removes every listener; safe to call more than once. */
  close(): void;
}

/**
 * Subscribes before the caller reads its baseline. `localChatIds` adds those
 * chats' events; the session's stale signal covers every chat's turns.
 */
export async function subscribeDirectTaskChanges(
  remote: ResolvedRemote,
  localChatIds: readonly string[],
): Promise<
  { ok: true; changes: DirectTaskChanges } | { ok: false; error: ToolError }
> {
  const opened = await openDirectSession(remote);
  if (!opened.ok) return { ok: false, error: opened.error };
  const { client } = opened.session;
  let dirty = false;
  let closed = false;
  let wake: (() => void) | null = null;
  const signalChange = (): void => {
    dirty = true;
    wake?.();
  };
  const stops: Array<() => void> = [];
  let stopped = false;
  const close = (): void => {
    if (stopped) return;
    stopped = true;
    for (const stop of stops.splice(0)) stop();
  };
  try {
    stops.push(
      ...localChatIds.map((chatLocalId) =>
        client.subscribe('chat.message', signalChange, { chatLocalId }),
      ),
      client.subscribe('session.snapshot-stale', signalChange),
      opened.session.onClosed(() => {
        closed = true;
        wake?.();
      }),
    );
  } catch (error) {
    close();
    throw error;
  }

  return {
    ok: true,
    changes: {
      next(ms, signal) {
        if (closed) return Promise.resolve('closed');
        if (signal?.aborted === true) return Promise.resolve('aborted');
        if (dirty) {
          dirty = false;
          return Promise.resolve('changed');
        }
        return new Promise<DirectTaskChange>((resolve) => {
          const settle = (change: DirectTaskChange): void => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            wake = null;
            if (change === 'changed') dirty = false;
            resolve(change);
          };
          const onAbort = (): void => settle('aborted');
          const timer = setTimeout(() => settle('timeout'), Math.max(0, ms));
          signal?.addEventListener('abort', onAbort, { once: true });
          wake = () => settle(closed ? 'closed' : 'changed');
        });
      },
      close,
    },
  };
}
