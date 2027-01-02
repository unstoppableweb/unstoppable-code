import type {
  ChatInputDeliveryEvent,
  ChatInputWithdrawal,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import { isRecord } from '@canopy/core-runtime/node/type-guards';

export const DAEMON_CLAUDE_TAKE_BACK_MS = 6_000;

type Delivery = Pick<ChatInputDeliveryEvent, 'attemptId' | 'phase'>;

function deliveryOf(data: unknown): Delivery | undefined {
  return isRecord(data) &&
    data.type === 'canopy_input_delivery' &&
    typeof data.attemptId === 'string'
    ? (data as unknown as Delivery)
    : undefined;
}

export const isInputPickup = (data: unknown): boolean =>
  deliveryOf(data)?.phase === 'picked-up';

export interface ClaudeFollowUps {
  submit<Result extends { readonly kind: string }>(
    attemptId: string,
    userMessageId: string,
    send: () => Promise<Result>,
  ): Promise<Result>;
  holds(data: unknown): boolean;
  takeBack(finish: (deliveries: readonly unknown[]) => void): boolean;
  letGo(): readonly unknown[];
  mayBeReadLater(): boolean;
}

export function createClaudeFollowUps(options: {
  readonly withdraw: (
    attemptId: string,
  ) => Promise<ChatInputWithdrawal> | undefined;
  readonly mayReturn: (userMessageId: string) => Promise<boolean>;
  readonly waitMs?: number | undefined;
}): ClaudeFollowUps {
  const unread = new Map<string, string>();
  const tried = new Set<string>();
  let waiting:
    | {
        readonly asked: readonly string[];
        readonly deliveries: unknown[];
        readonly later: unknown[];
        readonly finish: (deliveries: readonly unknown[]) => void;
        readonly timer: ReturnType<typeof setTimeout>;
        finished: boolean;
      }
    | undefined;

  const forget = (attemptId: string): void => {
    unread.delete(attemptId);
    tried.delete(attemptId);
  };
  const finish = (): void => {
    if (!waiting || waiting.finished) return;
    waiting.finished = true;
    clearTimeout(waiting.timer);
    waiting.finish(waiting.deliveries);
  };
  const finishOnceSettled = (): void => {
    if (waiting?.asked.every((attemptId) => !unread.has(attemptId))) finish();
  };
  const takeOneBack = async (attemptId: string): Promise<void> => {
    const userMessageId = unread.get(attemptId);
    if (userMessageId === undefined) return;
    const mayReturn = await options.mayReturn(userMessageId).catch(() => false);
    if (!mayReturn || !waiting || !unread.has(attemptId)) return;
    const answer = await options.withdraw(attemptId);
    if (answer?.kind !== 'withdrawn') return;
    forget(attemptId);
    finishOnceSettled();
  };

  return {
    submit: async (attemptId, userMessageId, send) => {
      unread.set(attemptId, userMessageId);
      const result = await send();
      if (result.kind === 'rejected') {
        forget(attemptId);
        finishOnceSettled();
      }
      return result;
    },
    holds: (data) => {
      const delivery = deliveryOf(data);
      const pickedUp = delivery?.phase === 'picked-up';
      if (delivery && (pickedUp || delivery.phase === 'withdrawn'))
        forget(delivery.attemptId);
      if (!waiting) return false;
      if (delivery && !pickedUp) {
        waiting.deliveries.push(data);
        finishOnceSettled();
        return true;
      }
      waiting.later.push(data);
      if (pickedUp) finish();
      return true;
    },
    takeBack: (whenSettled) => {
      const asked = [...unread.keys()].filter((id) => !tried.has(id));
      if (asked.length === 0) return false;
      const timer = setTimeout(
        finish,
        options.waitMs ?? DAEMON_CLAUDE_TAKE_BACK_MS,
      );
      waiting = {
        asked,
        deliveries: [],
        later: [],
        finish: whenSettled,
        timer,
        finished: false,
      };
      for (const attemptId of asked) {
        tried.add(attemptId);
        void takeOneBack(attemptId).catch(() => undefined);
      }
      return true;
    },
    letGo: () => {
      const later = waiting?.later ?? [];
      if (waiting) clearTimeout(waiting.timer);
      waiting = undefined;
      return later;
    },
    mayBeReadLater: () => unread.size > 0,
  };
}
