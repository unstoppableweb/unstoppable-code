import type { ComposerRecoveryTranscriptMessage } from '@canopy/ui-app/composer-recovery';
import { isConversationV2SendRefusal } from './send-failure-notices';
import type { DeliveryOutboxEntry } from './types';

/**
 * Refused cloud sends this tab may hand back to the composer (CAN-6401), as
 * desktop does (CAN-5972, CAN-6364). The page hook owns the deliveries; the
 * shared chat panel's composer recovery owns the draft. A refused row leaves
 * the queue only once the composer has taken its draft back: until then, or
 * when the composer has moved on, it stays failed with Try again.
 */
export interface ConversationV2SendRefusal {
  readonly userMessageId: string;
  readonly clientRequestId: string;
  /**
   * The delivery's `attempts` when it was refused. A recovered draft belongs
   * to that attempt only: a later attempt refused again keeps its row.
   */
  readonly attempt: number;
}

/** `entry` is still the refused attempt `refusal` recorded. */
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

/**
 * What removing a recovered row came to. `not-ready`: the chat's binding or
 * its restored outbox isn't there yet, so the store tries again later.
 */
export type ConversationV2WithdrawOutcome =
  | 'withdrawn'
  | 'not-ready'
  | 'not-refused';

type Withdraw = (
  chatId: string,
  refusal: ConversationV2SendRefusal,
) => ConversationV2WithdrawOutcome;

export interface ConversationV2SendRefusalStore {
  /**
   * Reads the chat's refused deliveries from its outbox, oldest first. Only a
   * send this tab minted a user message id for can be handed back. Also
   * removes the rows whose drafts were recovered before their delivery was
   * restored.
   */
  readonly observe: (
    chatId: string,
    deliveries: readonly DeliveryOutboxEntry[],
    userMessageIdFor: (clientRequestId: string) => string | undefined,
  ) => void;
  /** The same array until the chat's refusals change. */
  readonly refusedUserMessageIds: (chatId: string) => readonly string[];
  /**
   * The composer took back the draft of `userMessageId`. Its row is removed
   * now or, while the chat's binding or outbox is still loading, once it is
   * observed; never once the row has been retried, even if that later
   * attempt was refused too.
   */
  readonly recovered: (chatId: string, userMessageId: string) => void;
  /** Registers who removes a recovered row; returns its unregistration. */
  readonly handleRecovered: (withdraw: Withdraw) => () => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly reset: () => void;
}

const NONE: readonly string[] = Object.freeze([]);

/**
 * The transcript composer recovery decides on. A send refused before any
 * turn never lands in it; its row stands in as the newest user message, so
 * recovery can tell that nothing came after it.
 */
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
  // Recovered rows not yet removed, per chat; and every refusal seen, so a
  // recovery reported while the outbox reloads can still name its row.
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
      // Settled first: the cancel republishes the outbox, which observes it
      // again before this returns, and must not cancel a second time.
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
      // A recovered row retried or sent meanwhile is the user's again, and
      // so is a later attempt refused again: its draft never came back.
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

/** The page's one store; `useCloudWorkspaces` resets it when the account changes. */
export const conversationV2SendRefusals: ConversationV2SendRefusalStore =
  createConversationV2SendRefusalStore();
