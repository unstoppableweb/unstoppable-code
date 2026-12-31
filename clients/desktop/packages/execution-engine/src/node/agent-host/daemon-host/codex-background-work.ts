import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import type { CodexChildSession } from './codex-child-session';
import type {
  CodexLeftTask,
  CodexThreadBackgroundWork,
  CodexThreadHandle,
} from '../../codex-runtime/thread-handle';

export interface DaemonCodexChatScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface DaemonCodexHeldLease {
  release(): void;
}

export interface DaemonCodexLeftWork {
  readonly byPerson: boolean;
  readonly settings: string | null;
}

export interface DaemonCodexOpenedThread {
  readonly account: string | null;
  readonly asksNothing: boolean;
}

export type ReadDaemonCodexLeftWork = () => Promise<DaemonCodexLeftWork>;

const UNREAD_WORK: DaemonCodexLeftWork = { byPerson: true, settings: null };

export interface DaemonCodexScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
}

export interface DaemonCodexBackgroundChat {
  readonly chatId: string;
  readonly liveTaskCount: number;
  readonly unknown?: true;
}

export interface DaemonCodexChatTasks {
  readonly scope: DaemonCodexChatScope;
  readonly tasks: readonly CodexLeftTask[];
}

export type DaemonCodexTrackedHandle = CodexThreadHandle &
  Required<
    Pick<
      CodexThreadHandle,
      | 'backgroundWork'
      | 'appServerProcess'
      | 'subscribeBackgroundWork'
      | 'reconcileBackgroundWork'
      | 'cleanBackgroundWork'
      | 'release'
      | 'canRunNextTurn'
      | 'leaveThread'
      | 'sharesAppServerWith'
    >
  >;

function tracks(handle: CodexThreadHandle): handle is DaemonCodexTrackedHandle {
  return (
    typeof handle.backgroundWork === 'function' &&
    typeof handle.appServerProcess === 'function' &&
    typeof handle.subscribeBackgroundWork === 'function' &&
    typeof handle.reconcileBackgroundWork === 'function' &&
    typeof handle.cleanBackgroundWork === 'function' &&
    typeof handle.release === 'function' &&
    typeof handle.canRunNextTurn === 'function' &&
    typeof handle.leaveThread === 'function' &&
    typeof handle.sharesAppServerWith === 'function'
  );
}

export interface DaemonCodexBackgroundEntry {
  readonly scope: DaemonCodexChatScope;
  formerChats: DaemonCodexChatScope[];
  readonly handle: DaemonCodexTrackedHandle;
  readonly host: symbol;
  process: number;
  epoch: string;
  opening: string | undefined;
  left: DaemonCodexLeftWork;
  lease: DaemonCodexHeldLease | undefined;
  readonly children: CodexChildSession | undefined;
  inTurn: boolean;
  claims: number;
  reading: boolean;
  readAgain: boolean;
  failed: boolean;
  failures: number;
  routeLost: boolean;
  closed: boolean;
  cleans: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  linger: ReturnType<typeof setTimeout> | undefined;
  childrenAtWork: boolean;
  childrenQuietAt: number;
  stopListening: () => void;
}

export interface DaemonCodexBackgroundClaim {
  readonly entries: readonly DaemonCodexBackgroundEntry[];
}

export interface DaemonCodexBackgroundWorkHost {
  claim(
    scope: DaemonCodexChatScope,
    threadId: string | null,
  ): DaemonCodexBackgroundClaim;
  reuse(
    scope: DaemonCodexChatScope,
    claim: DaemonCodexBackgroundClaim,
    opening: string,
  ): CodexThreadHandle | null;
  leave(claim: DaemonCodexBackgroundClaim): Promise<void>;
  subagentAtWork(
    of: DaemonCodexBackgroundClaim | DaemonCodexChatScope,
  ): Promise<boolean>;
  settle(
    scope: DaemonCodexChatScope,
    handle: CodexThreadHandle | null,
    claim: DaemonCodexBackgroundClaim | undefined,
    opening?: string,
    lease?: DaemonCodexHeldLease,
    children?: CodexChildSession,
    readLeft?: ReadDaemonCodexLeftWork,
  ): Promise<void>;
  close(): void;
}

export interface DaemonCodexBackgroundWork {
  host(): DaemonCodexBackgroundWorkHost;
  held(): boolean;
  subscribe(
    listener: (change: DaemonCodexBackgroundChange) => void,
  ): () => void;
  inScope(scope: DaemonCodexScope): DaemonCodexBackgroundChat[];
  tasks(): readonly DaemonCodexChatTasks[];
  watchTasks(listener: () => void): () => void;
  leftWork(scope: DaemonCodexChatScope): DaemonCodexLeftWork | undefined;
  lowerMode(scope: DaemonCodexChatScope, mode: ApprovalMode): void;
  endChat(scope: DaemonCodexChatScope): Promise<void>;
  endScope(scope: DaemonCodexScope): Promise<void>;
}

export type DaemonCodexEndReason =
  | 'commands_ended'
  | 'process_ended'
  | 'handed_over'
  | 'unreadable_closed'
  | 'scope_deleted'
  | 'host_stopped';

export type DaemonCodexBackgroundChange =
  | {
      readonly kind: 'starter_read';
      readonly scope: DaemonCodexChatScope;
      readonly threadId: string;
    }
  | {
      readonly kind: 'kept';
      readonly scope: DaemonCodexChatScope;
      readonly threadId: string;
    }
  | {
      readonly kind: 'let_go';
      readonly scope: DaemonCodexChatScope;
      readonly threadId: string;
      readonly reason: DaemonCodexEndReason;
    };

export interface DaemonCodexBackgroundWorkOptions {
  readonly retryDelaysMs?: readonly number[];
  readonly repeatMs?: number;
  readonly closedReadLimit?: number;
  readonly scopeEndTimeoutMs?: number;
}

const RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 60_000] as const;
const REPEAT_MS = 60_000;
const REPEAT_JITTER_MS = 10_000;
const CLOSED_READ_LIMIT = 3;
const CHILD_LINGER_MS = 2_000;
const SCOPE_END_TIMEOUT_MS = 5_000;
const CLOSED_MARK_MS = 10 * 60_000;

const hasChildren = (children: CodexChildSession | undefined): boolean =>
  (children?.children.parents().size ?? 0) > 0;
const chatKey = (scope: DaemonCodexChatScope): string =>
  JSON.stringify([scope.workspaceId, scope.worktreeId, scope.chatId]);
const scopeKey = (scope: DaemonCodexScope): string =>
  JSON.stringify([scope.workspaceId, scope.worktreeId]);
const sameChat = (
  left: DaemonCodexChatScope,
  right: DaemonCodexChatScope,
): boolean => chatKey(left) === chatKey(right);
const chatInScope = (
  chat: DaemonCodexChatScope,
  scope: DaemonCodexScope,
): boolean =>
  chat.workspaceId === scope.workspaceId &&
  chat.worktreeId === scope.worktreeId;
const inScopeOf = (
  entry: DaemonCodexBackgroundEntry,
  scope: DaemonCodexScope,
): boolean => chatInScope(entry.scope, scope);

export function createDaemonCodexBackgroundWork(
  options: DaemonCodexBackgroundWorkOptions = {},
): DaemonCodexBackgroundWork {
  const delays =
    options.retryDelaysMs && options.retryDelaysMs.length > 0
      ? options.retryDelaysMs
      : RETRY_DELAYS_MS;
  const repeatMs = options.repeatMs ?? REPEAT_MS;
  const closedReadLimit = options.closedReadLimit ?? CLOSED_READ_LIMIT;
  const scopeEndTimeoutMs = options.scopeEndTimeoutMs ?? SCOPE_END_TIMEOUT_MS;
  const entries = new Set<DaemonCodexBackgroundEntry>();
  const listeners = new Set<(change: DaemonCodexBackgroundChange) => void>();
  const changed = (change: DaemonCodexBackgroundChange): void => {
    for (const listener of [...listeners])
      try {
        listener(change);
      } catch {}
  };
  const taskListeners = new Set<() => void>();
  const tasksChanged = (): void => {
    for (const listener of [...taskListeners])
      try {
        listener();
      } catch {}
  };
  const closedChats = new Map<string, number>();
  const closedScopes = new Map<string, number>();

  const isClosed = (scope: DaemonCodexChatScope): boolean => {
    const now = Date.now();
    for (const [marks, key] of [
      [closedChats, chatKey(scope)],
      [closedScopes, scopeKey(scope)],
    ] as const) {
      const until = marks.get(key);
      if (until !== undefined && until <= now) marks.delete(key);
      else if (until !== undefined) return true;
    }
    return false;
  };

  const workOf = (
    handle: DaemonCodexTrackedHandle,
  ): CodexThreadBackgroundWork | null => {
    try {
      return handle.backgroundWork();
    } catch {
      return null;
    }
  };
  const processOf = (handle: DaemonCodexTrackedHandle): number | undefined => {
    try {
      return handle.appServerProcess();
    } catch {
      return undefined;
    }
  };

  const runningIn = (
    entry: DaemonCodexBackgroundEntry,
  ): { readonly count: number; readonly unknown: boolean } | undefined => {
    const current = workOf(entry.handle);
    if (current === null || processOf(entry.handle) !== entry.process)
      return undefined;
    const unknown =
      entry.reading ||
      entry.failed ||
      entry.routeLost ||
      current.epoch !== entry.epoch ||
      current.reconciling;
    return unknown || current.liveTaskCount > 0
      ? { count: current.liveTaskCount, unknown }
      : undefined;
  };

  const noteChildren = (entry: DaemonCodexBackgroundEntry): void => {
    const working = (entry.handle.childrenAtWork?.() ?? 0) > 0;
    if (entry.childrenAtWork && !working) entry.childrenQuietAt = Date.now();
    entry.childrenAtWork = working;
  };

  const childrenQuietInMs = (entry: DaemonCodexBackgroundEntry): number => {
    if (processOf(entry.handle) !== entry.process) return 0;
    const working =
      entry.handle.childrenAtWork?.() ?? workOf(entry.handle)?.liveTaskCount;
    if (working) return Infinity;
    return hasChildren(entry.children)
      ? entry.childrenQuietAt + CHILD_LINGER_MS - Date.now()
      : 0;
  };

  const noteLeft = (
    entry: DaemonCodexBackgroundEntry,
    before: readonly DaemonCodexLeftWork[],
    read: ReadDaemonCodexLeftWork | undefined,
  ): void => {
    const pending = { ...UNREAD_WORK };
    entry.left = pending;
    if (!read) return;
    void Promise.resolve()
      .then(read)
      .catch(() => UNREAD_WORK)
      .then((left) => {
        if (!entries.has(entry) || entry.left !== pending) return;
        entry.left = {
          ...left,
          byPerson: left.byPerson || before.some(({ byPerson }) => byPerson),
        };
        changed({
          kind: 'starter_read',
          scope: entry.scope,
          threadId: entry.handle.threadId,
        });
      });
  };

  const letGo = (
    handle: DaemonCodexTrackedHandle,
    how: 'unsubscribe' | 'release',
  ): void => {
    if (how === 'unsubscribe' && processOf(handle) !== undefined)
      void handle.unsubscribe().catch(() => undefined);
    else
      try {
        handle.release();
      } catch {}
  };

  const drop = (
    entry: DaemonCodexBackgroundEntry,
    how: 'unsubscribe' | 'release',
    reason: DaemonCodexEndReason,
  ): void => {
    if (!entries.delete(entry)) return;
    tasksChanged();
    entry.stopListening();
    clearTimeout(entry.timer);
    entry.timer = undefined;
    clearTimeout(entry.linger);
    const shared = [...entries].some(
      (other) =>
        other.handle.threadId === entry.handle.threadId &&
        other.handle.sharesAppServerWith(entry.handle),
    );
    letGo(entry.handle, shared ? 'release' : how);
    entry.lease?.release();
    if (reason !== 'handed_over' && entry.claims === 0)
      entry.children?.dispose();
    changed({
      kind: 'let_go',
      scope: entry.scope,
      threadId: entry.handle.threadId,
      reason,
    });
  };

  const schedule = (entry: DaemonCodexBackgroundEntry): void => {
    if (!entries.has(entry) || entry.reading || entry.inTurn) return;
    clearTimeout(entry.timer);
    const delay = entry.failed
      ? (delays[Math.min(entry.failures - 1, delays.length - 1)] ?? 0)
      : repeatMs + Math.random() * Math.min(REPEAT_JITTER_MS, repeatMs / 2);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void read(entry);
    }, delay);
    entry.timer.unref?.();
  };

  const evaluate = (
    entry: DaemonCodexBackgroundEntry,
    lingered = false,
  ): void => {
    clearTimeout(entry.linger);
    noteChildren(entry);
    if (!entries.has(entry) || entry.inTurn) return;
    const current = workOf(entry.handle);
    const process = processOf(entry.handle);
    if (
      current === null ||
      process === undefined ||
      process !== entry.process
    ) {
      drop(entry, 'release', 'process_ended');
      return;
    }
    if (current.epoch !== entry.epoch) {
      entry.epoch = current.epoch;
      entry.routeLost = true;
      queueMicrotask(() => {
        if (!entries.has(entry)) return;
        if (processOf(entry.handle) !== entry.process)
          drop(entry, 'release', 'process_ended');
        else void read(entry);
      });
      return;
    }
    if (
      entry.claims > 0 ||
      entry.reading ||
      entry.failed ||
      entry.routeLost ||
      current.reconciling ||
      current.liveTaskCount > 0
    )
      return;
    if (!lingered && hasChildren(entry.children)) {
      entry.linger = setTimeout(() => evaluate(entry, true), CHILD_LINGER_MS);
      entry.linger.unref?.();
      return;
    }
    drop(entry, 'unsubscribe', 'commands_ended');
  };

  async function read(entry: DaemonCodexBackgroundEntry): Promise<void> {
    if (!entries.has(entry) || entry.inTurn) return;
    if (entry.reading) {
      entry.readAgain = true;
      return;
    }
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.reading = true;
    let answered = false;
    try {
      answered = await entry.handle.reconcileBackgroundWork();
    } catch {
      answered = false;
    }
    entry.reading = false;
    if (!entries.has(entry)) return;
    if (answered) {
      entry.failed = false;
      entry.failures = 0;
      entry.routeLost = false;
    } else {
      entry.failed = true;
      entry.failures += 1;
      if (entry.closed && entry.failures >= closedReadLimit) {
        drop(entry, 'unsubscribe', 'unreadable_closed');
        return;
      }
    }
    if (entry.readAgain) {
      entry.readAgain = false;
      await read(entry);
      return;
    }
    if (
      answered &&
      entry.closed &&
      (workOf(entry.handle)?.liveTaskCount ?? 0) > 0
    ) {
      if (entry.cleans >= closedReadLimit) {
        drop(entry, 'unsubscribe', 'unreadable_closed');
        return;
      }
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        void endEntry(entry);
      }, delays[0] ?? 0);
      entry.timer.unref?.();
      return;
    }
    evaluate(entry);
    schedule(entry);
  }

  const cleanBounded = async (
    entry: DaemonCodexBackgroundEntry,
  ): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    entry.children?.refuseRequests();
    try {
      return await Promise.race([
        entry.handle.cleanBackgroundWork().catch(() => false),
        new Promise<boolean>((done) => {
          timer = setTimeout(() => done(false), scopeEndTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  async function endEntry(entry: DaemonCodexBackgroundEntry): Promise<void> {
    if (!entries.has(entry)) return;
    entry.closed = true;
    entry.cleans += 1;
    await cleanBounded(entry);
    await read(entry);
  }

  const hold = (
    scope: DaemonCodexChatScope,
    handle: DaemonCodexTrackedHandle,
    host: symbol,
    current: CodexThreadBackgroundWork,
    inherited: readonly DaemonCodexChatScope[],
    opening: string | undefined,
    lease: DaemonCodexHeldLease | undefined,
    children: CodexChildSession | undefined,
  ): DaemonCodexBackgroundEntry | undefined => {
    const process = processOf(handle);
    if (process === undefined) {
      letGo(handle, 'release');
      lease?.release();
      children?.dispose();
      return undefined;
    }
    const entry: DaemonCodexBackgroundEntry = {
      scope: {
        workspaceId: scope.workspaceId,
        worktreeId: scope.worktreeId,
        chatId: scope.chatId,
      },
      formerChats: [],
      handle,
      host,
      process,
      epoch: current.epoch,
      opening,
      left: UNREAD_WORK,
      lease,
      children,
      inTurn: false,
      claims: 0,
      reading: false,
      readAgain: false,
      failed: false,
      failures: 0,
      routeLost: false,
      closed: false,
      cleans: 0,
      timer: undefined,
      linger: undefined,
      childrenAtWork: false,
      childrenQuietAt: Date.now(),
      stopListening: () => undefined,
    };
    for (const chat of inherited)
      if (
        !sameChat(chat, entry.scope) &&
        !entry.formerChats.some((known) => sameChat(known, chat))
      )
        entry.formerChats.push(chat);
    entries.add(entry);
    tasksChanged();
    changed({ kind: 'kept', scope: entry.scope, threadId: handle.threadId });
    try {
      entry.stopListening = handle.subscribeBackgroundWork(() => {
        tasksChanged();
        evaluate(entry);
      });
    } catch {}
    void read(entry);
    return entry;
  };

  const host = (): DaemonCodexBackgroundWorkHost => {
    const token = Symbol('codex-background-work-host');
    let closed = false;
    return {
      claim(scope, threadId) {
        closedChats.delete(chatKey(scope));
        closedScopes.delete(scopeKey(scope));
        const claimed: DaemonCodexBackgroundEntry[] = [];
        if (threadId !== null)
          for (const entry of entries)
            if (entry.host === token && entry.handle.threadId === threadId) {
              entry.claims += 1;
              claimed.push(entry);
            }
        return { entries: claimed };
      },
      reuse(scope, claim, opening) {
        const [entry, other] = claim.entries;
        if (
          !entry ||
          other ||
          !entries.has(entry) ||
          entry.claims !== 1 ||
          entry.closed ||
          entry.routeLost ||
          entry.opening !== opening ||
          !sameChat(entry.scope, scope) ||
          processOf(entry.handle) !== entry.process ||
          workOf(entry.handle)?.epoch !== entry.epoch ||
          !entry.handle.canRunNextTurn()
        )
          return null;
        clearTimeout(entry.timer);
        entry.timer = undefined;
        entry.inTurn = true;
        return entry.handle;
      },
      async leave(claim) {
        await Promise.all(
          claim.entries.map(async (entry) => {
            if (!entries.has(entry) || entry.inTurn) return;
            entry.opening = undefined;
            entry.routeLost = true;
            await entry.handle.leaveThread().catch(() => undefined);
          }),
        );
      },
      async subagentAtWork(of) {
        const ofChat = (): DaemonCodexBackgroundEntry[] =>
          [...entries].filter((entry) =>
            'entries' in of
              ? of.entries.includes(entry)
              : [entry.scope, ...entry.formerChats].some((chat) =>
                  sameChat(chat, of),
                ),
          );
        for (;;) {
          await Promise.all(
            ofChat()
              .filter((entry) => childrenQuietInMs(entry) === Infinity)
              .map(async (entry) => {
                await entry.handle
                  .confirmChildrenAtWork?.()
                  .catch(() => undefined);
              }),
          );
          const quietInMs = Math.max(0, ...ofChat().map(childrenQuietInMs));
          if (quietInMs === Infinity) return true;
          if (quietInMs === 0) return false;
          await new Promise((resolve) => setTimeout(resolve, quietInMs));
        }
      },
      async settle(scope, handle, claim, opening, lease, children, readLeft) {
        let handedOver = false;
        const leftBefore: DaemonCodexLeftWork[] = [];
        const inherited: DaemonCodexChatScope[] = [];
        const leases = lease ? [lease] : [];
        const priors = claim?.entries ?? [];
        for (const prior of priors) {
          prior.claims = Math.max(0, prior.claims - 1);
          if (
            handle &&
            handle !== prior.handle &&
            handle.threadId === prior.handle.threadId &&
            entries.has(prior) &&
            tracks(handle) &&
            prior.handle.sharesAppServerWith(handle)
          ) {
            if (prior.lease) leases.push(prior.lease);
            prior.lease = undefined;
            drop(prior, 'release', 'handed_over');
            handedOver = true;
            inherited.push(prior.scope, ...prior.formerChats);
            leftBefore.push(prior.left);
          }
        }
        for (const prior of priors)
          if (!entries.has(prior) && prior.children !== children)
            prior.children?.dispose();
        const closing = isClosed(scope);
        let reused = false;
        for (const prior of priors)
          if (entries.has(prior)) {
            if (prior.inTurn && prior.handle === handle) {
              reused = true;
              prior.inTurn = false;
              prior.childrenQuietAt = Date.now();
              prior.opening = opening;
              noteLeft(prior, [prior.left], readLeft);
              prior.process = processOf(prior.handle) ?? prior.process;
              prior.epoch = workOf(prior.handle)?.epoch ?? prior.epoch;
            }
            if (closing && prior.claims === 0) void endEntry(prior);
            else if (prior.routeLost || prior.handle === handle)
              void read(prior);
            else evaluate(prior);
          }
        const releaseLeases = (): void => {
          for (const held of leases) held.release();
        };
        if (!handle || reused) {
          releaseLeases();
          if (!reused) children?.dispose();
          return;
        }
        const current = tracks(handle) && !closed ? workOf(handle) : null;
        if (
          current === null ||
          !tracks(handle) ||
          (!handedOver &&
            !current.reconciling &&
            current.liveTaskCount === 0 &&
            !hasChildren(children))
        ) {
          await handle.unsubscribe().catch(() => undefined);
          releaseLeases();
          children?.dispose();
          return;
        }
        const entry = hold(
          scope,
          handle,
          token,
          current,
          inherited,
          opening,
          leases.length > 0 ? { release: releaseLeases } : undefined,
          children,
        );
        if (entry) noteLeft(entry, leftBefore, readLeft);
        if (entry && closing) void endEntry(entry);
      },
      close() {
        closed = true;
        for (const entry of [...entries])
          if (entry.host === token) drop(entry, 'release', 'host_stopped');
      },
    };
  };

  return {
    host,
    held: () => entries.size > 0,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    inScope(scope) {
      const chats = new Map<string, { count: number; unknown: boolean }>();
      for (const entry of entries) {
        const chat = [entry.scope, ...entry.formerChats].find((candidate) =>
          chatInScope(candidate, scope),
        );
        if (!chat) continue;
        const running = runningIn(entry);
        if (!running) continue;
        const listed = chats.get(chat.chatId) ?? {
          count: 0,
          unknown: false,
        };
        listed.count += running.count;
        listed.unknown ||= running.unknown;
        chats.set(chat.chatId, listed);
      }
      return [...chats]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([chatId, { count, unknown }]) => ({
          chatId,
          liveTaskCount: count,
          ...(unknown && { unknown: true as const }),
        }));
    },
    tasks: () =>
      [...entries].flatMap((entry) => {
        const tasks =
          processOf(entry.handle) === entry.process
            ? (workOf(entry.handle)?.tasks ?? [])
            : [];
        return tasks.length > 0 ? [{ scope: entry.scope, tasks }] : [];
      }),
    watchTasks(listener) {
      taskListeners.add(listener);
      return () => void taskListeners.delete(listener);
    },
    leftWork(scope) {
      const left = [...entries].flatMap((entry) =>
        [entry.scope, ...entry.formerChats].some((chat) =>
          sameChat(chat, scope),
        ) && runningIn(entry)
          ? [
              entry.opening === undefined
                ? { ...entry.left, settings: null }
                : entry.left,
            ]
          : [],
      );
      const [first, ...others] = left;
      return first && others.length > 0
        ? { byPerson: left.some(({ byPerson }) => byPerson), settings: null }
        : first;
    },
    lowerMode(scope, mode) {
      for (const entry of entries)
        if (sameChat(entry.scope, scope)) entry.children?.lowerMode(mode);
    },
    async endChat(scope) {
      closedChats.set(chatKey(scope), Date.now() + CLOSED_MARK_MS);
      const closing = [...entries].filter(
        (entry) => sameChat(entry.scope, scope) && entry.claims === 0,
      );
      await Promise.all(
        closing.map((entry) => endEntry(entry).catch(() => undefined)),
      );
    },
    async endScope(scope) {
      closedScopes.set(scopeKey(scope), Date.now() + CLOSED_MARK_MS);
      for (const entry of entries)
        entry.formerChats = entry.formerChats.filter(
          (chat) => !chatInScope(chat, scope),
        );
      const ending = [...entries].filter((entry) => inScopeOf(entry, scope));
      if (ending.length === 0) return;
      const confirmed = await Promise.all(
        ending.map((entry) => cleanBounded(entry)),
      );
      ending.forEach((entry, index) => {
        if (entry.inTurn) return;
        if (confirmed[index]) drop(entry, 'unsubscribe', 'scope_deleted');
        else if (entries.has(entry)) {
          entry.closed = true;
          entry.cleans = Math.max(entry.cleans, 1);
          void read(entry);
        }
      });
    },
  };
}
