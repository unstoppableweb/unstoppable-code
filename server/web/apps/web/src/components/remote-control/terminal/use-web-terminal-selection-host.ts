'use client';

import { useEffect, useLayoutEffect, useRef } from 'react';
import {
  configureTerminalActivityHost,
  registerTerminalClientLifecycle,
  useTerminalActivityStore,
} from '@canopy/app-state/terminal';

/**
 * The activity-store key for a web task: the cloud runtime stamps terminal
 * events with the task's workspace and worktree local ids.
 */
export function webTerminalWorktreeKey(
  workspaceLocalId: string,
  worktreeLocalId: string,
): string {
  return `${workspaceLocalId}/${worktreeLocalId}`;
}

/**
 * Answers the shared terminal activity store's `isWorktreeSelected` with the
 * task the user can actually see (`null` while App Advisor, the archive, or
 * New Task covers it), and marks a task's terminals seen when it becomes that
 * task.
 *
 * The store asks from event handlers, so the answer is read from a ref rather
 * than a captured render value. The callback is bound to one terminal client:
 * it is installed when that client binds and removed when it is replaced,
 * disposed, or this host unmounts.
 */
export function useWebTerminalSelectionHost(
  visibleWorktreeKey: string | null,
): void {
  const visibleKeyRef = useRef(visibleWorktreeKey);
  useLayoutEffect(() => {
    visibleKeyRef.current = visibleWorktreeKey;
  }, [visibleWorktreeKey]);

  useEffect(
    () =>
      registerTerminalClientLifecycle(({ isCurrent }): (() => void) => {
        configureTerminalActivityHost({
          isWorktreeSelected: (worktreeKey): boolean =>
            isCurrent() && visibleKeyRef.current === worktreeKey,
        });
        return (): void => configureTerminalActivityHost({});
      }),
    [],
  );

  useEffect(() => {
    if (visibleWorktreeKey === null) return;
    useTerminalActivityStore
      .getState()
      .markWorktreeTerminalSeen(visibleWorktreeKey);
  }, [visibleWorktreeKey]);
}
