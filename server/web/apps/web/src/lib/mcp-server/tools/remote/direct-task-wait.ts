import type { ResolvedRemote } from '../../remotes/types';
import type { ToolError } from '../../tool-errors';
import { openDirectSession } from './target';

export type DirectTaskChange = 'changed' | 'timeout' | 'closed' | 'aborted';

export interface DirectTaskChanges {
  next(ms: number, signal?: AbortSignal): Promise<DirectTaskChange>;
  close(): void;
}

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
