import { create } from 'zustand';
import {
  ClaudeTerminalLaunchError,
  isClaudeTerminalLaunchRejectedResponse,
} from '@canopy/desktop-shared/types';
import type {
  ClaudeTerminalCleanupReason,
  ClaudeTerminalLaunchRequest,
  ClaudeTerminalRuntimeState,
  ClaudeTerminalTurnState,
  TranscriptSyncResult,
  TerminalExitEvent,
} from '@canopy/desktop-shared/types';

export interface ClaudeTerminalClientState {
  projectId: string;
  worktreeId: string;
  chatId: string;
  terminalId?: string;
  sessionKey?: string;
  sdkSessionId?: string;
  turnState: ClaudeTerminalTurnState;
  readyForInput?: boolean;
  firstOutputAt?: number;
  launchStatus: 'idle' | 'starting' | 'ready' | 'error';
  errorMessage?: string;
  lastSync?: TranscriptSyncResult;
  autoSendPending?: boolean;
  lastLaunchConsumedInitialPrompt?: boolean;
  userInterruptPending?: boolean;
  userInterruptPendingAt?: number;
}

export interface ClaudeTerminalStoreState {
  byChat: Record<string, ClaudeTerminalClientState>;
  terminalIdIndex: Record<string, string>;
  inFlightLaunch: Record<string, Promise<ClaudeTerminalClientState>>;

  ensureLaunch(
    request: ClaudeTerminalLaunchRequest,
    mayLaunch?: () => boolean,
  ): Promise<ClaudeTerminalClientState>;

  cleanup(
    projectId: string,
    worktreeId: string,
    chatId: string,
    reason: ClaudeTerminalCleanupReason,
  ): Promise<void>;

  getStateForChat(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): ClaudeTerminalClientState | undefined;

  markAutoSendPending(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): void;

  clearAutoSendPending(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): void;

  markUserInterrupted(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): void;
}

function makeChatKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `${projectId}/${worktreeId}/${chatId}`;
}

function emptyState(
  projectId: string,
  worktreeId: string,
  chatId: string,
): ClaudeTerminalClientState {
  return {
    projectId,
    worktreeId,
    chatId,
    turnState: 'uninitialized',
    launchStatus: 'idle',
  };
}

export const useClaudeTerminalStore = create<ClaudeTerminalStoreState>(
  (set, get) => ({
    byChat: {},
    terminalIdIndex: {},
    inFlightLaunch: {},

    ensureLaunch: async (
      request,
      mayLaunch,
    ): Promise<ClaudeTerminalClientState> => {
      const { projectId, worktreeId, chatId } = request;
      const key = makeChatKey(projectId, worktreeId, chatId);

      const existingPromise = get().inFlightLaunch[key];
      if (existingPromise !== undefined) {
        return existingPromise;
      }
      const existingState = get().byChat[key];
      if (
        existingState &&
        existingState.launchStatus === 'ready' &&
        existingState.terminalId
      ) {
        const liveState = await window.api.claudeTerminal
          .getState(projectId, worktreeId, chatId)
          .catch(() => undefined);
        if (
          liveState?.terminalId &&
          liveState.turnState !== 'exited' &&
          liveState.turnState !== 'error' &&
          liveState.turnState !== 'cleaning_up'
        ) {
          return {
            ...existingState,
            terminalId: liveState.terminalId,
            turnState: liveState.turnState,
            readyForInput: liveState.readyForInput === true,
            ...(liveState.firstOutputAt !== undefined
              ? { firstOutputAt: liveState.firstOutputAt }
              : {}),
            lastLaunchConsumedInitialPrompt: false,
          };
        }
        const racedPromise = get().inFlightLaunch[key];
        if (racedPromise !== undefined) {
          return racedPromise;
        }
      }
      if (mayLaunch?.() === false)
        throw new Error('Stopped before the terminal was launched.');

      set((state) => ({
        byChat: {
          ...state.byChat,
          [key]: {
            ...(state.byChat[key] ?? emptyState(projectId, worktreeId, chatId)),
            launchStatus: 'starting',
            errorMessage: undefined,
          },
        },
      }));

      const launchPromise = (async (): Promise<ClaudeTerminalClientState> => {
        try {
          const response = await window.api.claudeTerminal.launch(request);
          if (isClaudeTerminalLaunchRejectedResponse(response))
            throw new ClaudeTerminalLaunchError(
              response.error.code,
              response.error.message,
            );
          const previousState = get().byChat[key];
          const nextState: ClaudeTerminalClientState = {
            projectId,
            worktreeId,
            chatId,
            terminalId: response.terminalId,
            sessionKey: response.sessionKey,
            sdkSessionId: response.sdkSessionId,
            turnState: response.state.turnState,
            ...(response.state.readyForInput === true
              ? { readyForInput: true }
              : {}),
            ...(response.state.firstOutputAt !== undefined
              ? { firstOutputAt: response.state.firstOutputAt }
              : {}),
            launchStatus: 'ready',
            ...(previousState?.autoSendPending
              ? { autoSendPending: true }
              : {}),
            ...(previousState?.userInterruptPending
              ? { userInterruptPending: true }
              : {}),
            lastLaunchConsumedInitialPrompt:
              response.initialPromptSubmitted === true,
          };
          set((state) => {
            const previousTerminalId = state.byChat[key]?.terminalId;
            const terminalIdIndex = { ...state.terminalIdIndex };
            if (
              previousTerminalId &&
              previousTerminalId !== response.terminalId
            ) {
              delete terminalIdIndex[previousTerminalId];
            }
            terminalIdIndex[response.terminalId] = key;
            return {
              byChat: { ...state.byChat, [key]: nextState },
              terminalIdIndex,
            };
          });
          return nextState;
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : 'Launch failed';
          set((state) => ({
            byChat: {
              ...state.byChat,
              [key]: {
                ...(state.byChat[key] ??
                  emptyState(projectId, worktreeId, chatId)),
                launchStatus: 'error',
                errorMessage,
                autoSendPending: false,
              },
            },
          }));
          throw error;
        } finally {
          set((state) => {
            const inFlightLaunch = { ...state.inFlightLaunch };
            delete inFlightLaunch[key];
            return { inFlightLaunch };
          });
        }
      })();

      set((state) => ({
        inFlightLaunch: { ...state.inFlightLaunch, [key]: launchPromise },
      }));
      return launchPromise;
    },

    cleanup: async (projectId, worktreeId, chatId, reason): Promise<void> => {
      const key = makeChatKey(projectId, worktreeId, chatId);
      try {
        await window.api.claudeTerminal.cleanup({
          projectId,
          worktreeId,
          chatId,
          reason,
        });
      } finally {
        set((state) => {
          const previousTerminalId = state.byChat[key]?.terminalId;
          const byChat = { ...state.byChat };
          delete byChat[key];
          const terminalIdIndex = { ...state.terminalIdIndex };
          if (previousTerminalId) {
            delete terminalIdIndex[previousTerminalId];
          }
          return { byChat, terminalIdIndex };
        });
      }
    },

    getStateForChat: (
      projectId,
      worktreeId,
      chatId,
    ): ClaudeTerminalClientState | undefined =>
      get().byChat[makeChatKey(projectId, worktreeId, chatId)],

    markAutoSendPending: (projectId, worktreeId, chatId): void => {
      const key = makeChatKey(projectId, worktreeId, chatId);
      set((state) => ({
        byChat: {
          ...state.byChat,
          [key]: {
            ...(state.byChat[key] ?? emptyState(projectId, worktreeId, chatId)),
            autoSendPending: true,
            userInterruptPending: false,
            userInterruptPendingAt: undefined,
          },
        },
      }));
    },

    clearAutoSendPending: (projectId, worktreeId, chatId): void => {
      const key = makeChatKey(projectId, worktreeId, chatId);
      set((state) => {
        const existing = state.byChat[key];
        if (!existing || existing.autoSendPending !== true) {
          return state;
        }
        return {
          byChat: {
            ...state.byChat,
            [key]: { ...existing, autoSendPending: false },
          },
        };
      });
    },

    markUserInterrupted: (projectId, worktreeId, chatId): void => {
      const key = makeChatKey(projectId, worktreeId, chatId);
      set((state) => {
        const existing = state.byChat[key];
        if (!existing) {
          return state;
        }
        return {
          byChat: {
            ...state.byChat,
            [key]: {
              ...existing,
              turnState: 'idle',
              autoSendPending: false,
              userInterruptPending: true,
              userInterruptPendingAt: Date.now(),
            },
          },
        };
      });
    },
  }),
);

export function isAutoTerminalSurfaceActive(
  state: ClaudeTerminalClientState | undefined,
): boolean {
  if (!state) return false;
  if (state.autoSendPending === true) return true;
  if (state.launchStatus === 'starting') return true;
  return state.turnState === 'starting' || state.turnState === 'running';
}

export function resolveChatInterfaceSurface(
  mode: 'canopy' | 'claude-code' | 'auto',
  state: ClaudeTerminalClientState | undefined,
): 'canopy' | 'terminal' {
  if (mode === 'claude-code') return 'terminal';
  if (mode === 'auto') {
    return isAutoTerminalSurfaceActive(state) ? 'terminal' : 'canopy';
  }
  return 'canopy';
}

let storedUnsubscribeCallbacks: Array<() => void> = [];

function applyStateChangedEvent(state: ClaudeTerminalRuntimeState): void {
  const terminalId = state.terminalId;
  if (!terminalId) {
    return;
  }
  const { terminalIdIndex, byChat } = useClaudeTerminalStore.getState();
  const key = terminalIdIndex[terminalId];
  if (!key) {
    return;
  }
  const existing = byChat[key];
  if (!existing) {
    return;
  }
  const autoSendSettled =
    state.turnState === 'exited' ||
    state.turnState === 'error' ||
    (existing.turnState === 'running' && state.turnState === 'idle');
  const interruptSafetyExpired =
    existing.userInterruptPending === true &&
    state.turnState === 'running' &&
    typeof existing.userInterruptPendingAt === 'number' &&
    Date.now() - existing.userInterruptPendingAt > 5_000;
  const ignoreRunningAfterUserInterrupt =
    existing.userInterruptPending === true &&
    state.turnState === 'running' &&
    !interruptSafetyExpired;
  const interruptSettled =
    existing.userInterruptPending === true &&
    (state.turnState === 'idle' ||
      state.turnState === 'error' ||
      state.turnState === 'exited');
  useClaudeTerminalStore.setState({
    byChat: {
      ...byChat,
      [key]: {
        ...existing,
        terminalId: state.terminalId ?? existing.terminalId,
        sessionKey: state.sessionKey ?? existing.sessionKey,
        sdkSessionId: state.sdkSessionId ?? existing.sdkSessionId,
        turnState: ignoreRunningAfterUserInterrupt
          ? existing.turnState
          : state.turnState,
        readyForInput: state.readyForInput === true,
        ...(state.firstOutputAt !== undefined
          ? { firstOutputAt: state.firstOutputAt }
          : {}),
        ...(autoSendSettled || ignoreRunningAfterUserInterrupt
          ? { autoSendPending: false }
          : {}),
        ...(interruptSettled || interruptSafetyExpired
          ? { userInterruptPending: false, userInterruptPendingAt: undefined }
          : {}),
        launchStatus:
          state.turnState === 'error'
            ? 'error'
            : state.turnState === 'exited'
              ? 'idle'
              : existing.launchStatus === 'starting'
                ? 'ready'
                : existing.launchStatus,
        ...(state.lastError ? { errorMessage: state.lastError } : {}),
      },
    },
  });
}

function applySyncCompletedEvent(result: TranscriptSyncResult): void {
  const { byChat } = useClaudeTerminalStore.getState();
  for (const [key, value] of Object.entries(byChat)) {
    const projectMatches =
      result.projectId === undefined || value.projectId === result.projectId;
    const worktreeMatches =
      result.worktreeId === undefined || value.worktreeId === result.worktreeId;
    if (value.chatId === result.chatId && projectMatches && worktreeMatches) {
      useClaudeTerminalStore.setState({
        byChat: {
          ...byChat,
          [key]: { ...value, lastSync: result },
        },
      });
      return;
    }
  }
}

function applyErrorEvent(event: { chatId: string; message: string }): void {
  const { byChat } = useClaudeTerminalStore.getState();
  for (const [key, value] of Object.entries(byChat)) {
    if (value.chatId === event.chatId) {
      useClaudeTerminalStore.setState({
        byChat: {
          ...byChat,
          [key]: {
            ...value,
            launchStatus: 'error',
            errorMessage: event.message,
          },
        },
      });
      return;
    }
  }
}

function applyTerminalExitEvent(event: TerminalExitEvent): void {
  const { terminalIdIndex, byChat } = useClaudeTerminalStore.getState();
  const key = terminalIdIndex[event.terminalId];
  if (!key) {
    return;
  }
  const existing = byChat[key];
  if (!existing) {
    return;
  }
  useClaudeTerminalStore.setState({
    byChat: {
      ...byChat,
      [key]: {
        ...existing,
        turnState: 'exited',
        readyForInput: false,
        launchStatus: 'idle',
        autoSendPending: false,
      },
    },
  });
}

export function initClaudeTerminalSubscriptions(): () => void {
  if (storedUnsubscribeCallbacks.length > 0) {
    return disposeClaudeTerminalSubscriptions;
  }
  const api =
    typeof window === 'undefined'
      ? undefined
      : (window.api?.claudeTerminal ?? undefined);
  if (!api) {
    return disposeClaudeTerminalSubscriptions;
  }
  const unsubState = api.onStateChanged(applyStateChangedEvent);
  const unsubSync = api.onSyncCompleted(applySyncCompletedEvent);
  const unsubError = api.onError(applyErrorEvent);
  const unsubExit =
    typeof window.api.terminal?.onExit === 'function'
      ? window.api.terminal.onExit(applyTerminalExitEvent)
      : (): void => {};
  storedUnsubscribeCallbacks = [unsubState, unsubSync, unsubError, unsubExit];
  return disposeClaudeTerminalSubscriptions;
}

export function disposeClaudeTerminalSubscriptions(): void {
  const callbacks = storedUnsubscribeCallbacks;
  storedUnsubscribeCallbacks = [];
  for (const cb of callbacks) {
    try {
      cb();
    } catch {}
  }
}
