import { logMainProcessWarn } from '../lib/main-process-logging';
import { registerDaemonChatCommitStep } from './daemon-chat-commits';
import { daemonHostsChatTurns } from './daemon-chat-live-turns-route';
import { hasDaemonChatActivity, type ChatWorkScope } from './daemon-chat-work';

const IDLE_STANDS_MS = 3_000;
const MAX_IDLE_STANDS_MS = 5_000;
const COMMIT_RECHECK_MS = 1_000;
const REFRESH_WAIT_MS = 3_000;
const BUSY_RECHECK_MS = 5_000;
const MAX_RECHECK_MS = 60_000;

export interface DaemonWorktreeChatWatchOptions {
  readonly onIdle: (scope: ChatWorkScope) => void;
  readonly hostsChats?: () => boolean;
  readonly hasWork?: (scope: ChatWorkScope) => Promise<boolean>;
  readonly now?: () => number;
}

export interface DaemonWorktreeChatWatch {
  working(scope: ChatWorkScope): boolean;
  refresh(scope: ChatWorkScope): Promise<void>;
  changed(scope: ChatWorkScope): void;
}

interface ScopeState {
  readonly scope: ChatWorkScope;
  idleAt: number | undefined;
  idleEndAt: number;
  readMs: number;
  held: boolean;
  reading: Promise<void> | undefined;
  changes: number;
  readAt: number;
  afterCommit: boolean;
  timerAt: number;
  retryMs: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  loggedUnknown: boolean;
}

const keyOf = ({ projectId, worktreeId }: ChatWorkScope): string =>
  JSON.stringify([projectId, worktreeId]);

export function createDaemonWorktreeChatWatch(
  options: DaemonWorktreeChatWatchOptions,
): DaemonWorktreeChatWatch {
  const hostsChats = options.hostsChats ?? daemonHostsChatTurns;
  const hasWork = options.hasWork ?? hasDaemonChatActivity;
  const now = options.now ?? Date.now;
  const states = new Map<string, ScopeState>();

  const stateOf = (scope: ChatWorkScope): ScopeState => {
    const key = keyOf(scope);
    let state = states.get(key);
    if (!state) {
      state = {
        scope: { projectId: scope.projectId, worktreeId: scope.worktreeId },
        idleAt: undefined,
        idleEndAt: 0,
        readMs: 0,
        held: false,
        reading: undefined,
        changes: 0,
        readAt: Number.NEGATIVE_INFINITY,
        afterCommit: false,
        timerAt: 0,
        retryMs: BUSY_RECHECK_MS,
        timer: undefined,
        loggedUnknown: false,
      };
      states.set(key, state);
    }
    return state;
  };
  const stands = (state: ScopeState): boolean =>
    state.idleAt !== undefined &&
    now() - state.idleEndAt <=
      Math.min(IDLE_STANDS_MS + 2 * state.readMs, MAX_IDLE_STANDS_MS);
  const sweep = (): void => {
    for (const [key, state] of Array.from(states))
      if (
        !state.held &&
        !state.reading &&
        state.timer === undefined &&
        !stands(state)
      )
        states.delete(key);
  };
  const readIn = (state: ScopeState, delayMs: number): void => {
    if (state.timer !== undefined && state.timerAt <= now() + delayMs) return;
    clearTimeout(state.timer);
    state.timerAt = now() + delayMs;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void read(state);
    }, delayMs);
    state.timer.unref?.();
  };
  const read = (state: ScopeState): Promise<void> => {
    if (state.reading) return state.reading;
    clearTimeout(state.timer);
    state.timer = undefined;
    const startedAt = now();
    state.readAt = startedAt;
    state.changes = 0;
    const afterCommit = state.afterCommit;
    state.afterCommit = false;
    state.reading = (async (): Promise<void> => {
      let idle = false;
      try {
        idle = !(await hasWork(state.scope));
        state.retryMs = BUSY_RECHECK_MS;
        state.loggedUnknown = false;
      } catch (error) {
        if (!state.loggedUnknown) {
          state.loggedUnknown = true;
          logMainProcessWarn(
            'Hook chats wait: the background service could not say whether a chat works in the worktree.',
            error,
          );
        }
        state.retryMs = Math.min(state.retryMs * 2, MAX_RECHECK_MS);
      }
      state.idleEndAt = now();
      state.readMs = state.idleEndAt - startedAt;
      idle &&= state.changes === 0;
      state.idleAt = idle ? startedAt : undefined;
    })();
    void state.reading.then(() => {
      state.reading = undefined;
      if (state.idleAt === undefined) {
        if (state.held)
          readIn(
            state,
            afterCommit || state.afterCommit
              ? Math.min(COMMIT_RECHECK_MS, state.retryMs)
              : state.retryMs,
          );
        return;
      }
      if (state.held) {
        state.held = false;
        options.onIdle(state.scope);
      }
    });
    return state.reading;
  };

  registerDaemonChatCommitStep({
    name: 'hook chats wait for a worktree',
    onCommit: ({ workspaceId, worktreeId }) => {
      const state = states.get(keyOf({ projectId: workspaceId, worktreeId }));
      if (!state) return;
      state.changes += 1;
      state.idleAt = undefined;
      if (!state.held) return;
      state.afterCommit = true;
      if (state.reading) return;
      const wait = state.readAt + COMMIT_RECHECK_MS - now();
      if (wait <= 0) void read(state);
      else readIn(state, wait);
    },
  });

  return {
    working: (scope): boolean => {
      if (!hostsChats()) return false;
      sweep();
      const state = stateOf(scope);
      if (stands(state)) return false;
      state.held = true;
      void read(state);
      return true;
    },
    refresh: async (scope): Promise<void> => {
      if (!hostsChats()) return;
      sweep();
      const state = stateOf(scope);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, REFRESH_WAIT_MS);
        timer.unref?.();
      });
      try {
        await Promise.race([
          (async (): Promise<void> => {
            if (state.reading) await state.reading;
            await read(state);
          })(),
          late,
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    changed: (scope): void => {
      const state = states.get(keyOf(scope));
      if (!state) return;
      state.changes += 1;
      state.idleAt = undefined;
    },
  };
}
