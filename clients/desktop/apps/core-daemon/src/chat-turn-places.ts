import { isDeepStrictEqual } from 'node:util';
import type { ExecutionChatTurnCount } from '@canopy/core-runtime';
import {
  CORE_CONFIG_COMMITTED_EVENT,
  CORE_CONFIG_INVALIDATED_EVENT,
  type CoreExecutionChatTurns,
} from '@canopy/protocol/canopy-core';
import { underOwnWorktreeId } from './chat-host-queue';
import type { DaemonChatRunningTurn } from './chat-turn-ownership';
import type { DaemonPreferenceDocument } from './preferences';

export const TURN_LIMIT_BLOCKER = 'turn-limit';
const SKIPPED_WAITER_MS = 5_000;
const APP_RETRY_MS = 20_000;
const RESERVED_PLACE_MS = 60_000;

export interface TurnPlaceRequest {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly chatId: string;
  readonly messageId: string;
  readonly senderChatId?: string | undefined;
  readonly mayWait: boolean;
  readonly inQueue?: boolean;
}

export interface DaemonChatTurnPlaces {
  take(request: TurnPlaceRequest): Promise<(() => void) | undefined>;
  isFull(): boolean;
  isWaiting(message: WaitingMessage): boolean;
  reserve(
    message: Omit<TurnPlaceRequest, 'mayWait'>,
    options?: {
      readonly triesAgain?: boolean;
      readonly startsAnyway?: boolean;
    },
  ): Promise<(() => void) | undefined>;
  changed(): void;
  queueChanged(): void;
  dispose(): void;
}

export interface DaemonChatTurnLimit {
  read(): Promise<number | null>;
  onChange(listener: () => void): () => void;
  report?(count: CoreExecutionChatTurns): void;
}

export function createDaemonChatTurnCount(): ExecutionChatTurnCount & {
  report(count: CoreExecutionChatTurns): void;
} {
  const listeners = new Set<() => void>();
  let current: CoreExecutionChatTurns | undefined;
  return {
    current: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    report: (next) => {
      if (isDeepStrictEqual(next, current)) return;
      current = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

export function createDaemonChatTurnLimit(
  document: Pick<DaemonPreferenceDocument, 'commitEvents' | 'readTyped'>,
  report: (count: CoreExecutionChatTurns) => void,
): DaemonChatTurnLimit {
  return {
    report,
    read: async () => {
      const { preferences, authority } = await document.readTyped();
      if (authority === 'unreadable')
        throw new Error('The chat limit could not be read.');
      return preferences.maxActiveChatTurns;
    },
    onChange: (listener) => {
      const { journal } = document.commitEvents;
      const subscribed = journal.subscribe(journal.head(), ({ event }) => {
        const { keys } = event.payload;
        if (
          event.name === CORE_CONFIG_INVALIDATED_EVENT ||
          (event.name === CORE_CONFIG_COMMITTED_EVENT &&
            Array.isArray(keys) &&
            keys.includes('maxActiveChatTurns'))
        )
          listener();
      });
      return () => {
        if (subscribed.kind === 'subscribed') subscribed.unsubscribe();
      };
    },
  };
}

interface Waiter {
  readonly queued?: WaitingMessage | undefined;
  readonly key: string;
  readonly senderChatId: string | undefined;
  readonly keepMs: number;
  wokenAt?: number;
}

type Chat = Pick<TurnPlaceRequest, 'scope' | 'chatId'>;
export type WaitingMessage = Pick<
  TurnPlaceRequest,
  'scope' | 'chatId' | 'messageId'
>;

const chatKeyOf = ({ scope, chatId }: Chat): string => {
  const { projectId, worktreeId } = underOwnWorktreeId(scope);
  return JSON.stringify([projectId, worktreeId, chatId]);
};

const messageKeyOf = (
  message: Pick<TurnPlaceRequest, 'scope' | 'chatId' | 'messageId'>,
): string => JSON.stringify([chatKeyOf(message), message.messageId]);

export function createDaemonChatTurnPlaces(options: {
  readonly limit: DaemonChatTurnLimit;
  readonly running: () => readonly DaemonChatRunningTurn[];
  readonly wakeWaiting: () => void;
  readonly stillQueued?: (message: WaitingMessage) => boolean;
  readonly onError: (error: unknown, context: string) => void;
  readonly now?: () => number;
}): DaemonChatTurnPlaces {
  const now = options.now ?? ((): number => performance.now());
  let limit: number | null = null;
  let disposed = false;
  let reading: Promise<void> | undefined;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  let skipTimer: ReturnType<typeof setTimeout> | undefined;
  const starting = new Map<symbol, Chat>();
  const reserved = new Map<string, () => void>();
  const waiters = new Map<string, Waiter>();
  const borrowers = new Map<string, string>();

  const occupied = (): Map<string, string> => {
    const chats = new Map<string, string>();
    for (const { scope } of options.running())
      chats.set(chatKeyOf({ scope, chatId: scope.chatId }), scope.chatId);
    for (const chat of starting.values())
      chats.set(chatKeyOf(chat), chat.chatId);
    return chats;
  };
  const settleBorrowers = (chats: ReadonlyMap<string, string>): void => {
    const live = new Set(chats.values());
    for (const [sender, borrower] of borrowers)
      if (!live.has(sender) || !chats.has(borrower)) borrowers.delete(sender);
  };
  const freePlaces = (): number => {
    if (limit === null) return Number.POSITIVE_INFINITY;
    const chats = occupied();
    settleBorrowers(chats);
    return limit - (chats.size - borrowers.size);
  };
  const mayBorrow = (senderChatId: string | undefined): boolean => {
    if (senderChatId === undefined || borrowers.has(senderChatId)) return false;
    return new Set(occupied().values()).has(senderChatId);
  };
  const mayStart = (id: string, waiter: Waiter): boolean => {
    const free = freePlaces();
    if (free === Number.POSITIVE_INFINITY || occupied().has(waiter.key))
      return true;
    const line = [...waiters.keys()];
    const place = line.indexOf(id);
    const ahead = place === -1 ? line.length : place;
    return free > ahead || mayBorrow(waiter.senderChatId);
  };
  const dropGone = (): boolean => {
    let dropped = false;
    for (const [id, { queued }] of waiters)
      if (queued && options.stillQueued?.(queued) === false)
        dropped = waiters.delete(id) || dropped;
    return dropped;
  };
  const skipDelay = (): number => {
    const at = now();
    const left = [...waiters.values()].flatMap(({ wokenAt, keepMs }) =>
      wokenAt === undefined ? [] : [wokenAt + keepMs - at],
    );
    return Math.max(1, Math.ceil(Math.min(SKIPPED_WAITER_MS, ...left)));
  };
  const dropSkipped = (): void => {
    skipTimer = undefined;
    const at = now();
    for (const [id, { wokenAt, keepMs }] of waiters)
      if (wokenAt !== undefined && wokenAt + keepMs <= at) waiters.delete(id);
    changed();
  };
  const wake = (): void => {
    wakeTimer = undefined;
    if (disposed) return;
    if (dropGone()) report();
    const ready = [...waiters].filter(([id, waiter]) => mayStart(id, waiter));
    if (ready.length === 0) return;
    const at = now();
    for (const [, waiter] of ready) waiter.wokenAt ??= at;
    skipTimer ??= setTimeout(dropSkipped, skipDelay());
    skipTimer.unref();
    options.wakeWaiting();
  };
  const report = (): void => {
    const chats = occupied();
    settleBorrowers(chats);
    options.limit.report?.({
      active: chats.size - borrowers.size,
      maxActive: limit,
      full: freePlaces() <= waiters.size,
    });
  };
  const changed = (): void => {
    if (disposed) return;
    report();
    if (waiters.size === 0) return;
    wakeTimer ??= setTimeout(wake, 0);
  };
  const readLimit = (): Promise<void> => {
    reading ??= options.limit
      .read()
      .then(
        (next) => {
          if (next === limit) return;
          limit = next;
          changed();
        },
        (error: unknown) => options.onError(error, 'chat-turn-places:limit'),
      )
      .finally(() => {
        reading = undefined;
      });
    return reading;
  };
  const stopFollowing = options.limit.onChange(() => {
    const earlier = reading;
    if (earlier) void earlier.then(readLimit);
    else void readLimit();
  });
  void readLimit();
  const waits = (
    message: Omit<TurnPlaceRequest, 'mayWait'>,
    keepMs: number,
  ): boolean => {
    const id = messageKeyOf(message);
    const { scope, chatId, messageId } = message;
    const waiter: Waiter = {
      ...(message.inQueue && { queued: { scope, chatId, messageId } }),
      key: chatKeyOf(message),
      senderChatId: message.senderChatId,
      keepMs,
    };
    if (mayStart(id, waiter)) return false;
    waiters.set(id, waiter);
    if (skipTimer === undefined) changed();
    else report();
    return true;
  };

  const hold = (message: Omit<TurnPlaceRequest, 'mayWait'>): (() => void) => {
    const { scope, chatId, senderChatId } = message;
    const chat = { scope, chatId };
    const key = chatKeyOf(chat);
    const needsSender =
      limit !== null && freePlaces() <= 0 && !occupied().has(key);
    if (needsSender && senderChatId !== undefined && mayBorrow(senderChatId))
      borrowers.set(senderChatId, key);
    waiters.delete(messageKeyOf(message));
    const place = Symbol(key);
    starting.set(place, chat);
    report();
    return () => {
      if (starting.delete(place)) changed();
    };
  };

  return {
    take: async (message) => {
      await readLimit();
      const id = messageKeyOf(message);
      const giveUpReserved = reserved.get(id);
      if (
        !giveUpReserved &&
        message.mayWait &&
        waits(message, SKIPPED_WAITER_MS)
      )
        return undefined;
      const leave = hold(message);
      giveUpReserved?.();
      return leave;
    },
    reserve: async (
      message,
      { triesAgain = false, startsAnyway = false } = {},
    ) => {
      await readLimit();
      const id = messageKeyOf(message);
      const earlier = reserved.get(id);
      if (earlier) return earlier;
      if (triesAgain) {
        if (waits(message, APP_RETRY_MS)) return undefined;
      } else if (
        !startsAnyway &&
        !mayStart(id, {
          key: chatKeyOf(message),
          senderChatId: message.senderChatId,
          keepMs: 0,
        })
      )
        return undefined;
      const leave = hold(message);
      const giveUp = (): void => {
        clearTimeout(timer);
        if (reserved.get(id) === giveUp) reserved.delete(id);
        leave();
      };
      const timer = setTimeout(giveUp, RESERVED_PLACE_MS);
      timer.unref();
      reserved.set(id, giveUp);
      return giveUp;
    },
    isFull: () => freePlaces() <= waiters.size,
    isWaiting: (message) => waiters.has(messageKeyOf(message)),
    changed,
    queueChanged: () => {
      if (!disposed && dropGone()) changed();
    },
    dispose: () => {
      disposed = true;
      stopFollowing();
      clearTimeout(wakeTimer);
      clearTimeout(skipTimer);
      for (const giveUp of [...reserved.values()]) giveUp();
      waiters.clear();
      starting.clear();
      borrowers.clear();
    },
  };
}
