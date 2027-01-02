'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useSelectedDirectComputerClient } from '@/components/chat/direct-remote-control-provider';
import {
  dispatchRemoteControlSetViewMode,
  type RemoteControlCommandSender,
} from '@/lib/remote-control/state-mutation-service';
import type { RemoteControlSidebarTarget } from './remote-control-target-types';
import type { RemoteControlSessionShellState } from './remote-control-types';
import {
  isTargetAvailable,
  resolveDefaultRemoteControlTarget,
  resolveRestoredRemoteControlTarget,
  resolveTargetForViewMode,
  viewModeForTarget,
} from './remote-control-targets';
import {
  readPersistedRemoteControlChatId,
  readPersistedRemoteControlTarget,
  writePersistedRemoteControlTarget,
} from './remote-control-selection-persistence';
import type { RemoteControlLastViewedCandidate } from './continue-last-viewed-from-shell-state';

const NOTHING_OPEN: RemoteControlSidebarTarget = { kind: 'empty' };

interface RemoteControlTargetSelectionOptions {
  readonly sessionId: string;
  readonly state: RemoteControlSessionShellState;
  readonly commandsDisabled: boolean;
  readonly send: RemoteControlCommandSender;
  readonly restoredTarget?: RemoteControlSidebarTarget | null;
  readonly restoredLastViewedTarget?: RemoteControlSidebarTarget | null;
}

interface RemoteControlTargetSelection {
  readonly target: RemoteControlSidebarTarget;
  readonly select: (target: RemoteControlSidebarTarget) => void;
  readonly lastViewed: RemoteControlLastViewedCandidate | null;
}

interface LastViewedOffer {
  readonly sessionId: string;
  readonly candidate: RemoteControlLastViewedCandidate | null;
}

function isComputerAway(
  target: RemoteControlSidebarTarget,
  state: RemoteControlSessionShellState,
): boolean {
  return (
    target.kind === 'worktree' &&
    !target.workspaceLocalId.startsWith('cloud:') &&
    state.workspaces.every((row) => row.localId.startsWith('cloud:'))
  );
}

function captureLastViewedOffer(
  sessionId: string,
  restored: RemoteControlSidebarTarget | null | undefined,
): LastViewedOffer {
  const persisted =
    restored === undefined
      ? readPersistedRemoteControlTarget(sessionId)
      : restored;
  if (persisted?.kind === 'worktree') {
    return {
      sessionId,
      candidate: {
        kind: 'worktree',
        workspaceLocalId: persisted.workspaceLocalId,
        worktreeLocalId: persisted.worktreeLocalId,
        chatId: readPersistedRemoteControlChatId(
          sessionId,
          persisted.workspaceLocalId,
          persisted.worktreeLocalId,
        ),
      },
    };
  }
  if (persisted?.kind === 'standalone-chat') {
    return {
      sessionId,
      candidate: {
        kind: 'standalone-chat',
        standaloneChatId: persisted.standaloneChatId,
      },
    };
  }
  return { sessionId, candidate: null };
}

export function useRemoteControlTargetSelection({
  sessionId,
  state,
  commandsDisabled,
  send,
  restoredTarget,
  restoredLastViewedTarget,
}: RemoteControlTargetSelectionOptions): RemoteControlTargetSelection {
  const initialTarget = useMemo(
    () =>
      resolveRestoredRemoteControlTarget(
        state,
        restoredTarget === undefined
          ? readPersistedRemoteControlTarget(sessionId)
          : restoredTarget,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const [target, setTarget] =
    useState<RemoteControlSidebarTarget>(initialTarget);
  const computerChosen = useSelectedDirectComputerClient().selection !== null;
  const waiting = computerChosen && isComputerAway(target, state);
  const previousChatsRef = useRef(state.chatSummaries);
  const restoreResolvedRef = useRef(false);
  const userSelectedRef = useRef(false);
  const [lastSeenServerViewMode, setLastSeenServerViewMode] = useState(
    state.viewMode,
  );
  const [storedLastViewedOffer, setLastViewedOffer] =
    useState<LastViewedOffer | null>(null);
  useEffect(() => {
    if (storedLastViewedOffer?.sessionId === sessionId) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLastViewedOffer(
      captureLastViewedOffer(sessionId, restoredLastViewedTarget),
    );
  }, [sessionId, restoredLastViewedTarget, storedLastViewedOffer]);
  const lastViewedOffer =
    storedLastViewedOffer?.sessionId === sessionId
      ? storedLastViewedOffer
      : null;

  useEffect(() => {
    if (restoreResolvedRef.current || userSelectedRef.current) return;
    const persisted = readPersistedRemoteControlTarget(sessionId);
    if (!persisted) {
      restoreResolvedRef.current = true;
      return;
    }
    if (isTargetAvailable(persisted, state)) {
      restoreResolvedRef.current = true;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setTarget(persisted);
      return;
    }
    if (state.worktrees.length > 0 || state.standaloneChats.length > 0) {
      restoreResolvedRef.current = true;
    }
  }, [sessionId, state]);

  useEffect(() => {
    setTarget((current) => {
      if (current.kind === 'empty') {
        const next = resolveDefaultRemoteControlTarget(state);
        return next.kind === 'empty' ? current : next;
      }
      if (isTargetAvailable(current, state)) return current;
      if (computerChosen && isComputerAway(current, state)) return current;
      const moved =
        current.kind === 'worktree'
          ? state.worktrees.find(
              (row) => row.localId === current.worktreeLocalId,
            )
          : undefined;
      const next: RemoteControlSidebarTarget =
        current.kind === 'worktree' && moved !== undefined
          ? { ...current, workspaceLocalId: moved.workspaceLocalId }
          : resolveDefaultRemoteControlTarget(
              state,
              current,
              previousChatsRef.current,
            );
      writePersistedRemoteControlTarget(sessionId, next);
      return next;
    });
  }, [computerChosen, sessionId, state]);

  useEffect(() => {
    previousChatsRef.current = state.chatSummaries;
  }, [state.chatSummaries]);

  if (state.viewMode !== lastSeenServerViewMode) {
    setLastSeenServerViewMode(state.viewMode);
    if (state.viewMode && viewModeForTarget(target) !== state.viewMode) {
      setTarget(resolveTargetForViewMode(state, state.viewMode));
    }
  }
  const select = (next: RemoteControlSidebarTarget): void => {
    userSelectedRef.current = true;
    if (next.kind !== 'empty') {
      setLastViewedOffer({ sessionId, candidate: null });
    }
    writePersistedRemoteControlTarget(sessionId, next);
    if (!commandsDisabled) {
      const viewMode = viewModeForTarget(next);
      if (viewMode && viewMode !== viewModeForTarget(target)) {
        void dispatchRemoteControlSetViewMode({ send, viewMode }).catch(
          () => {},
        );
      }
    }
    setTarget(next);
  };

  return {
    target: waiting ? NOTHING_OPEN : target,
    select,
    lastViewed: lastViewedOffer?.candidate ?? null,
  };
}
