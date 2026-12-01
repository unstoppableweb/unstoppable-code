'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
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

interface RemoteControlTargetSelectionOptions {
  readonly sessionId: string;
  readonly state: RemoteControlSessionShellState;
  readonly commandsDisabled: boolean;
  readonly send: RemoteControlCommandSender;
  /**
   * Restored on mount in place of the persisted target (`null` restores the
   * default). Hydration passes the target the server painted with; the
   * persisted one is then restored after mount like any later restore.
   */
  readonly restoredTarget?: RemoteControlSidebarTarget | null;
  /**
   * Optional restored browser destination for the offer, independent of the
   * server-painted selection above. Undefined reads storage after mount;
   * explicit null means no offer.
   */
  readonly restoredLastViewedTarget?: RemoteControlSidebarTarget | null;
}

interface RemoteControlTargetSelection {
  readonly target: RemoteControlSidebarTarget;
  readonly select: (target: RemoteControlSidebarTarget) => void;
  /**
   * The New Task Last viewed offer (CAN-1783): the destination this browser
   * had persisted when the session opened, until the first destination
   * selection consumes it. Restores and fallbacks neither consume nor
   * replace it.
   */
  readonly lastViewed: RemoteControlLastViewedCandidate | null;
}

interface LastViewedOffer {
  readonly sessionId: string;
  readonly candidate: RemoteControlLastViewedCandidate | null;
}

/**
 * Reads the offer's destination once. `restored` stands in for the persisted
 * target when supplied; `null` means there is none. Workspace and empty
 * targets have no Last viewed row.
 */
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

/** Portal-owned exact-target restore and server view-scope synchronization. */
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
    // Mount-time restore is intentionally one-shot; streamed state is handled
    // by the guarded effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const [target, setTarget] =
    useState<RemoteControlSidebarTarget>(initialTarget);
  const previousChatsRef = useRef(state.chatSummaries);
  const restoreResolvedRef = useRef(false);
  const userSelectedRef = useRef(false);
  const [lastSeenServerViewMode, setLastSeenServerViewMode] = useState(
    state.viewMode,
  );
  const [storedLastViewedOffer, setLastViewedOffer] =
    useState<LastViewedOffer | null>(null);
  // Capture before the restore/fallback effects can persist another target.
  // Waiting until mount keeps browser-local state out of the hydration paint.
  // A new paired session hides the old offer immediately, then reads its own
  // storage once. A consumed (null-candidate) offer is already initialized.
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
      // A worktree an Add repository combine moved keeps its id under its
      // new project: follow it before any fallback picks a sibling.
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
  }, [sessionId, state]);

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
    // Any destination selection consumes the offer, the current one included.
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

  return { target, select, lastViewed: lastViewedOffer?.candidate ?? null };
}
