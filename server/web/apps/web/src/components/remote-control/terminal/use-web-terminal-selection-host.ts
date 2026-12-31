'use client';

import { useEffect, useLayoutEffect, useRef } from 'react';
import {
  configureTerminalActivityHost,
  registerTerminalClientLifecycle,
  useTerminalActivityStore,
} from '@canopy/app-state/terminal';

export function webTerminalWorktreeKey(
  workspaceLocalId: string,
  worktreeLocalId: string,
): string {
  return `${workspaceLocalId}/${worktreeLocalId}`;
}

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
