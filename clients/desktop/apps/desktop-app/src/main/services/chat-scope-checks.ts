export interface ChatScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface ChatScopeCheckResult {
  readonly held: readonly string[];
  readonly refused: readonly string[];
  readonly unfinished: readonly string[] | 'asked';
  readonly outcome: 'answered' | 'not asked' | 'failed';
  readonly stillRunning?: Promise<void>;
}

export interface ChatScopeChecksOptions {
  readonly check: (
    scope: ChatScope,
    asksFor: (chatId: string) => boolean,
  ) => Promise<ChatScopeCheckResult>;
  readonly retryDelayMs: (tries: number) => number;
  readonly minIntervalMs: number;
}

export interface ChatScopeChecks {
  changed(scope: ChatScope): void;
  forget(scope: ChatScope): void;
  stop(): void;
}

interface HeldChat {
  readonly tries: number;
  readonly checkAt: number;
  readonly refused: boolean;
}

interface ScopeState {
  readonly scope: ChatScope;
  readonly held: Map<string, HeldChat>;
  due: Set<string> | 'all';
  forgotten: boolean;
  running: boolean;
  failures: number;
  earliest: number;
  timer?: ReturnType<typeof setTimeout>;
}

const now = (): number => performance.now();

export function createChatScopeChecks({
  check,
  retryDelayMs,
  minIntervalMs,
}: ChatScopeChecksOptions): ChatScopeChecks {
  const scopes = new Map<string, ScopeState>();
  let stopped = false;

  const keyOf = ({ projectId, worktreeId }: ChatScope): string =>
    JSON.stringify([projectId, worktreeId]);

  const nextCheckAt = (state: ScopeState): number | undefined => {
    if (state.due === 'all' || state.due.size > 0) return state.earliest;
    const waits = Array.from(state.held.values(), ({ checkAt }) => checkAt);
    return waits.length === 0
      ? undefined
      : Math.max(state.earliest, Math.min(...waits));
  };

  const addDue = (state: ScopeState, chats: ScopeState['due']): void => {
    if (chats === 'all') state.due = 'all';
    else if (state.due !== 'all')
      for (const chatId of Array.from(chats)) state.due.add(chatId);
  };

  const plan = (state: ScopeState): void => {
    clearTimeout(state.timer);
    if (stopped || state.running) return;
    const at = state.forgotten ? state.earliest : nextCheckAt(state);
    if (at === undefined || at === Infinity) return;
    if (state.forgotten && at <= now()) {
      scopes.delete(keyOf(state.scope));
      return;
    }
    state.timer = setTimeout(
      () => {
        if (state.forgotten) plan(state);
        else void run(state, at);
      },
      Math.max(0, at - now()),
    );
    state.timer.unref?.();
  };

  const run = async (state: ScopeState, plannedAt: number): Promise<void> => {
    const startedAt = Math.max(plannedAt, now());
    const tries = new Map<string, number>();
    const { due } = state;
    for (const [chatId, held] of Array.from(state.held)) {
      const startsOver = due === 'all' && !held.refused;
      if (!startsOver && held.checkAt > startedAt) continue;
      if (!startsOver) tries.set(chatId, held.tries);
      state.held.delete(chatId);
    }
    const asked =
      due === 'all' ? due : new Set([...due, ...Array.from(tries.keys())]);
    state.due = new Set();
    state.running = true;
    const result = await check(state.scope, (chatId) =>
      asked === 'all' ? !state.held.has(chatId) : asked.has(chatId),
    );
    state.running = false;
    const endedAt = now();
    const hold = (chatIds: readonly string[], refused: boolean): void => {
      for (const chatId of chatIds) {
        const before = tries.get(chatId) ?? 0;
        state.held.set(chatId, {
          tries: before + 1,
          checkAt: endedAt + retryDelayMs(before),
          refused,
        });
      }
    };
    hold(result.held, false);
    hold(result.refused, true);
    addDue(
      state,
      result.unfinished === 'asked' ? asked : new Set(result.unfinished),
    );
    if (result.outcome === 'failed') {
      const waitEnds = endedAt + retryDelayMs(state.failures);
      state.failures += 1;
      state.earliest = result.stillRunning ? Infinity : waitEnds;
      void result.stillRunning?.then(() => {
        state.earliest = waitEnds;
        plan(state);
      });
    } else {
      if (result.outcome === 'answered') state.failures = 0;
      state.earliest = startedAt + minIntervalMs;
    }
    plan(state);
  };

  return {
    changed: (scope): void => {
      if (stopped) return;
      const key = keyOf(scope);
      const state = scopes.get(key) ?? {
        scope,
        held: new Map<string, HeldChat>(),
        due: 'all',
        forgotten: false,
        running: false,
        failures: 0,
        earliest: 0,
      };
      scopes.set(key, state);
      state.forgotten = false;
      state.due = 'all';
      plan(state);
    },
    forget: (scope): void => {
      const state = scopes.get(keyOf(scope));
      if (!state) return;
      state.forgotten = true;
      plan(state);
    },
    stop: (): void => {
      stopped = true;
      for (const { timer } of Array.from(scopes.values())) clearTimeout(timer);
      scopes.clear();
    },
  };
}
