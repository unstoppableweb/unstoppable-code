'use client';

import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { DeleteBackgroundTrayWatcher } from '@canopy/ui-app';
import type { RemoteControlPanelProps } from './remote-control-panel-stub';
import type { RemoteControlSessionShellState } from './remote-control-types';

type DeleteResult = Awaited<ReturnType<DeleteBackgroundTrayWatcher>>;
interface PendingDelete {
  commandId?: string;
  readonly resolve: (result: DeleteResult) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}
const SESSION_CHANGED =
  'The paired session changed. Check the watcher before trying again.';

/** A queued command is not a deletion receipt; wait for its desktop completion. */
export function useRemoteControlWatcherDeletion({
  sessionId,
  enabled,
  state,
  onSendCommand,
}: {
  readonly sessionId: string;
  readonly enabled: boolean;
  readonly state: Pick<
    RemoteControlSessionShellState,
    'completedCommandIds' | 'failedCommandErrors'
  >;
  readonly onSendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
}): DeleteBackgroundTrayWatcher | undefined {
  const latest = useRef({ sessionId, enabled, state });
  const pending = useRef(new Set<PendingDelete>());
  const finish = useCallback(
    (waiter: PendingDelete, result: DeleteResult): void => {
      if (!pending.current.delete(waiter)) return;
      clearTimeout(waiter.timer);
      waiter.resolve(result);
    },
    [],
  );
  useLayoutEffect(() => {
    if (
      latest.current.sessionId !== sessionId ||
      latest.current.enabled !== enabled
    ) {
      for (const waiter of pending.current)
        finish(waiter, { ok: false, error: SESSION_CHANGED });
    }
    latest.current = { sessionId, enabled, state };
    for (const waiter of pending.current) {
      if (!waiter.commandId) continue;
      const error = state.failedCommandErrors[waiter.commandId];
      if (error !== undefined) finish(waiter, { ok: false, error });
      else if (state.completedCommandIds.includes(waiter.commandId))
        finish(waiter, { ok: true });
    }
  }, [sessionId, enabled, state, finish]);
  useEffect(() => {
    const waiters = pending.current;
    return (): void => {
      for (const waiter of waiters)
        finish(waiter, { ok: false, error: SESSION_CHANGED });
    };
  }, [finish]);
  const remove = useCallback<DeleteBackgroundTrayWatcher>(
    (watcherId, notifySubscriber) => {
      if (!latest.current.enabled || latest.current.sessionId !== sessionId)
        return Promise.resolve({ ok: false, error: SESSION_CHANGED });
      return new Promise<DeleteResult>((resolve) => {
        const waiter: PendingDelete = {
          resolve,
          timer: setTimeout(
            () =>
              finish(waiter, {
                ok: false,
                error:
                  'Deletion is not confirmed. Check the connection and try again.',
              }),
            30_000,
          ),
        };
        pending.current.add(waiter);
        void onSendCommand({
          type: 'portal.watcher.delete',
          payload: { watcherId, notifySubscriber },
        }).then(
          (response): void => {
            // A session change, unmount or timeout may settle this while POST is pending.
            if (!pending.current.has(waiter)) return;
            if (response.ok === false || response.error !== undefined) {
              finish(waiter, {
                ok: false,
                error:
                  response.error ?? 'Could not delete the watcher. Try again.',
              });
              return;
            }
            waiter.commandId = response.commandId;
            const current = latest.current.state;
            const error = current.failedCommandErrors[response.commandId];
            if (error !== undefined) finish(waiter, { ok: false, error });
            else if (
              response.result?.ok === true ||
              current.completedCommandIds.includes(response.commandId)
            )
              finish(waiter, { ok: true });
          },
          (): void =>
            finish(waiter, {
              ok: false,
              error:
                'Could not delete the watcher. Check the connection and try again.',
            }),
        );
      });
    },
    [onSendCommand, sessionId, finish],
  );
  return enabled ? remove : undefined;
}
