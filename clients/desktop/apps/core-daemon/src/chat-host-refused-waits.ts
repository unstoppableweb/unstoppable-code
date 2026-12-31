import type { DaemonChatQueueExecutionSeam } from './chat-host-queue';
import type {
  DaemonDesktopOwnerPresence,
  WaitingChat,
} from './chat-host-start-waiting';

const CONNECTED_RETRY_MS = 2_000;
const AWAY_RETRY_MS = 5 * 60_000;
const HELD_RETRY_MS = 1_000;
const HELD_RETRY_MAX_MS = 30_000;
const READ_LIMIT_MS = 10_000;

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('Reading what holds a message timed out.')),
        ms,
      );
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

export interface RefusedWaits {
  note(
    target: WaitingChat,
    row: { readonly queueEntryId: string; readonly messageId: string },
    retryInMs: number | undefined,
  ): void;
  parked(queueEntryId: string): void;
  stopped(queueEntryId: string, revision: number): void;
  waits(queueEntryId: string): boolean;
  held(queueEntryId: string): void;
  dispatching(target: WaitingChat, messageId: string): () => void;
  dispose(): void;
}

interface Wait {
  readonly target: WaitingChat;
  readonly messageId: string;
  readonly retryInMs: number | undefined;
  revision?: number;
  timer?: ReturnType<typeof setTimeout>;
  heldMs?: number;
  reading?: true;
}

export function createRefusedWaits(options: {
  readonly owner?: DaemonDesktopOwnerPresence;
  readonly revisionOf: (
    target: WaitingChat,
    queueEntryId: string,
  ) => number | undefined;
  readonly heldBy: (
    target: WaitingChat,
    queueEntryId: string,
  ) => Promise<'held' | 'limit' | undefined>;
  readonly wake: (target: WaitingChat, queueEntryId: string) => void;
  readonly inPlace?: (
    target: WaitingChat,
    run: (signal?: AbortSignal) => Promise<boolean>,
  ) => void;
  readonly onError: (error: unknown, context: string) => void;
  readonly readLimitMs?: number;
}): RefusedWaits {
  const { owner } = options;
  const waits = new Map<string, Wait>();
  const drop = (queueEntryId: string, wait: Wait): void => {
    clearTimeout(wait.timer);
    delete wait.timer;
    if (waits.get(queueEntryId) === wait) waits.delete(queueEntryId);
  };
  const isCurrent = (queueEntryId: string, wait: Wait): boolean => {
    if (waits.get(queueEntryId) !== wait || wait.revision === undefined)
      return false;
    if (options.revisionOf(wait.target, queueEntryId) === wait.revision)
      return true;
    drop(queueEntryId, wait);
    return false;
  };
  const arm = (queueEntryId: string, wait: Wait, delayMs: number): void => {
    clearTimeout(wait.timer);
    wait.timer = setTimeout(() => tryAgain(queueEntryId, wait), delayMs);
    wait.timer.unref?.();
  };
  const lookLater = (queueEntryId: string, wait: Wait): void => {
    const delayMs = wait.heldMs ?? HELD_RETRY_MS;
    wait.heldMs = Math.min(delayMs * 2, HELD_RETRY_MAX_MS);
    arm(queueEntryId, wait, delayMs);
  };
  const look = async (
    queueEntryId: string,
    wait: Wait,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    if (wait.reading || !isCurrent(queueEntryId, wait)) return false;
    let held: 'held' | 'limit' | undefined;
    try {
      wait.reading = true;
      const read = options.heldBy(wait.target, queueEntryId).finally(() => {
        delete wait.reading;
      });
      held = await within(read, options.readLimitMs ?? READ_LIMIT_MS);
    } catch (error) {
      options.onError(error, 'chat-host:refused-wait');
      held = 'held';
    }
    if (!isCurrent(queueEntryId, wait)) return false;
    if (signal?.aborted) return false;
    if (held === 'held') {
      lookLater(queueEntryId, wait);
      return false;
    }
    clearTimeout(wait.timer);
    delete wait.timer;
    options.wake(wait.target, queueEntryId);
    return true;
  };
  function tryAgain(queueEntryId: string, wait: Wait): void {
    if (!isCurrent(queueEntryId, wait)) return;
    if (wait.reading) {
      lookLater(queueEntryId, wait);
      return;
    }
    arm(queueEntryId, wait, CONNECTED_RETRY_MS);
    const run = (signal?: AbortSignal): Promise<boolean> =>
      look(queueEntryId, wait, signal);
    if (options.inPlace && owner?.subscribed())
      options.inPlace(wait.target, run);
    else void run();
  }
  const off = owner?.onSubscribed(() => {
    for (const [queueEntryId, wait] of [...waits])
      if (wait.retryInMs === undefined && wait.timer)
        tryAgain(queueEntryId, wait);
  });
  return {
    note: (
      { projectId, worktreeId, chatId },
      { queueEntryId, messageId },
      retryInMs,
    ) => {
      clearTimeout(waits.get(queueEntryId)?.timer);
      for (const [id, wait] of [...waits])
        if (wait.revision !== undefined) isCurrent(id, wait);
      waits.set(queueEntryId, {
        target: { projectId, worktreeId, chatId },
        messageId,
        retryInMs,
      });
    },
    parked: (queueEntryId) => {
      const wait = waits.get(queueEntryId);
      if (!wait || wait.timer) return;
      wait.revision ??= options.revisionOf(wait.target, queueEntryId);
      if (!isCurrent(queueEntryId, wait)) return drop(queueEntryId, wait);
      arm(
        queueEntryId,
        wait,
        wait.retryInMs ??
          (owner?.subscribed() ? CONNECTED_RETRY_MS : AWAY_RETRY_MS),
      );
    },
    stopped: (queueEntryId, revision) => {
      const wait = waits.get(queueEntryId);
      if (!wait) return;
      wait.revision ??= revision;
      isCurrent(queueEntryId, wait);
    },
    waits: (queueEntryId) => {
      const wait = waits.get(queueEntryId);
      return wait !== undefined && isCurrent(queueEntryId, wait);
    },
    held: (queueEntryId) => {
      const wait = waits.get(queueEntryId);
      if (wait && !wait.timer && isCurrent(queueEntryId, wait))
        lookLater(queueEntryId, wait);
    },
    dispatching: ({ projectId, worktreeId, chatId }, messageId) => {
      const found = [...waits].find(
        ([, { target, messageId: refused }]) =>
          refused === messageId &&
          target.projectId === projectId &&
          target.worktreeId === worktreeId &&
          target.chatId === chatId,
      );
      if (!found) return () => undefined;
      const [queueEntryId, wait] = found;
      clearTimeout(wait.timer);
      delete wait.timer;
      return () => drop(queueEntryId, wait);
    },
    dispose: () => {
      off?.();
      for (const { timer } of waits.values()) clearTimeout(timer);
      waits.clear();
    },
  };
}

export function withRefusedWaits(
  execution: DaemonChatQueueExecutionSeam,
  waits: RefusedWaits,
): DaemonChatQueueExecutionSeam {
  return {
    ...execution,
    dispatch: async (request, ...rest) => {
      const over = waits.dispatching(request, request.userMessageId);
      try {
        return await execution.dispatch(request, ...rest);
      } finally {
        over();
      }
    },
  };
}
