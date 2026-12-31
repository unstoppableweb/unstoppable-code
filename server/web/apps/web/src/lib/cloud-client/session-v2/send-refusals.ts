import type { ComposerRecoveryTranscriptMessage } from '@canopy/ui-app/composer-recovery';
import { isConversationV2SendRefusal } from './send-failure-notices';
import type { DeliveryOutboxEntry } from './types';

export interface ConversationV2SendRefusal {
  readonly userMessageId: string;
  readonly clientRequestId: string;
  readonly attempt: number;
}

export function isRecoveredAttempt(
  refusal: ConversationV2SendRefusal,
  entry: DeliveryOutboxEntry,
): boolean {
  return (
    entry.clientRequestId === refusal.clientRequestId &&
    entry.attempts === refusal.attempt &&
    isConversationV2SendRefusal(entry)
  );
}

export type ConversationV2WithdrawOutcome =
  | 'withdrawn'
  | 'not-ready'
  | 'not-refused';

type Withdraw = (
  chatId: string,
  refusal: ConversationV2SendRefusal,
) => ConversationV2WithdrawOutcome;

export interface ConversationV2SendRefusalStore {
  readonly observe: (
    chatId: string,
    deliveries: readonly DeliveryOutboxEntry[],
    userMessageIdFor: (clientRequestId: string) => string | undefined,
  ) => void;
  readonly refusedUserMessageIds: (chatId: string) => readonly string[];
  readonly recovered: (chatId: string, userMessageId: string) => void;
  readonly handleRecovered: (withdraw: Withdraw) => () => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly reset: () => void;
}

const NONE: readonly string[] = Object.freeze([]);

export function withRefusedSends(
  transcript: readonly ComposerRecoveryTranscriptMessage[] | null,
  refusedUserMessageIds: readonly string[],
): readonly ComposerRecoveryTranscriptMessage[] | null {
  const unlanded = refusedUserMessageIds.filter(
    (id) => !transcript?.some((message) => message.id === id),
  );
  return unlanded.length === 0
    ? transcript
    : [
        ...(transcript ?? []),
        ...unlanded.map((id) => ({
          id,
          isUser: true,
          hasAgentActivity: false,
        })),
      ];
}

export function createConversationV2SendRefusalStore(): ConversationV2SendRefusalStore {
  let refusalsByChat = new Map<string, readonly ConversationV2SendRefusal[]>();
  let idsByChat = new Map<string, readonly string[]>();
  let pendingByChat = new Map<string, Map<string, ConversationV2SendRefusal>>();
  let knownByChat = new Map<string, Map<string, ConversationV2SendRefusal>>();
  let generation = 0;
  let withdraw: Withdraw | null = null;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const settle = (chatId: string, clientRequestId: string): void => {
    const pending = pendingByChat.get(chatId);
    pending?.delete(clientRequestId);
    if (pending?.size === 0) pendingByChat.delete(chatId);
    const known = knownByChat.get(chatId);
    for (const [userMessageId, refusal] of known ?? [])
      if (refusal.clientRequestId === clientRequestId)
        known?.delete(userMessageId);
    if (known?.size === 0) knownByChat.delete(chatId);
  };
  const apply = (chatId: string): void => {
    const pending = pendingByChat.get(chatId);
    if (withdraw === null || pending === undefined) return;
    for (const refusal of [...pending.values()]) {
      const started = generation;
      settle(chatId, refusal.clientRequestId);
      if (withdraw(chatId, refusal) !== 'not-ready' || started !== generation)
        continue;
      const retry = pendingByChat.get(chatId) ?? new Map();
      retry.set(refusal.clientRequestId, refusal);
      pendingByChat.set(chatId, retry);
    }
  };
  return {
    observe(chatId, deliveries, userMessageIdFor) {
      const next = deliveries.flatMap((entry) => {
        if (!isConversationV2SendRefusal(entry)) return [];
        const userMessageId = userMessageIdFor(entry.clientRequestId);
        return userMessageId === undefined
          ? []
          : [
              {
                userMessageId,
                clientRequestId: entry.clientRequestId,
                attempt: entry.attempts,
              },
            ];
      });
      for (const mark of [...(pendingByChat.get(chatId)?.values() ?? [])]) {
        const entry = deliveries.find(
          (candidate) => candidate.clientRequestId === mark.clientRequestId,
        );
        if (entry !== undefined && !isRecoveredAttempt(mark, entry))
          settle(chatId, mark.clientRequestId);
      }
      if (next.length > 0) {
        const known = knownByChat.get(chatId) ?? new Map();
        for (const refusal of next) known.set(refusal.userMessageId, refusal);
        knownByChat.set(chatId, known);
      }
      const current = refusalsByChat.get(chatId) ?? [];
      if (
        current.length !== next.length ||
        current.some(
          (refusal, index) =>
            refusal.userMessageId !== next[index]?.userMessageId ||
            refusal.clientRequestId !== next[index]?.clientRequestId ||
            refusal.attempt !== next[index]?.attempt,
        )
      ) {
        refusalsByChat = new Map(refusalsByChat);
        idsByChat = new Map(idsByChat);
        if (next.length === 0) {
          refusalsByChat.delete(chatId);
          idsByChat.delete(chatId);
        } else {
          refusalsByChat.set(chatId, next);
          idsByChat.set(
            chatId,
            next.map((refusal) => refusal.userMessageId),
          );
        }
        notify();
      }
      if (
        next.some(
          (refusal) =>
            pendingByChat.get(chatId)?.get(refusal.clientRequestId)?.attempt ===
            refusal.attempt,
        )
      )
        apply(chatId);
    },
    refusedUserMessageIds: (chatId) => idsByChat.get(chatId) ?? NONE,
    recovered(chatId, userMessageId) {
      const refusal =
        refusalsByChat
          .get(chatId)
          ?.find((candidate) => candidate.userMessageId === userMessageId) ??
        knownByChat.get(chatId)?.get(userMessageId);
      if (refusal === undefined) return;
      const pending = pendingByChat.get(chatId) ?? new Map();
      pending.set(refusal.clientRequestId, refusal);
      pendingByChat.set(chatId, pending);
      apply(chatId);
    },
    handleRecovered(handler) {
      withdraw = handler;
      for (const chatId of [...pendingByChat.keys()]) apply(chatId);
      return () => {
        if (withdraw === handler) withdraw = null;
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reset() {
      generation += 1;
      pendingByChat = new Map();
      knownByChat = new Map();
      if (refusalsByChat.size === 0) return;
      refusalsByChat = new Map();
      idsByChat = new Map();
      notify();
    },
  };
}

export const conversationV2SendRefusals: ConversationV2SendRefusalStore =
  createConversationV2SendRefusalStore();
