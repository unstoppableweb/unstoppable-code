import { useMemo } from 'react';
import { create } from 'zustand';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import {
  deriveBotProposalCardModel,
  readBotProposalToolCall,
  readRoutineChangeToolCall,
  type BotProposalCardRefusal,
} from '@canopy/ui-shared/components/bots';
import type {
  BotProposalRefusalReason,
  BotProposalView,
} from '@canopy/desktop-shared/lib/bot-proposals';
import { brand } from '@/lib/brand';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import type { KeepsOwnRow } from './tool-step-groups';

type Assert<T extends true> = T;
type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/**
 * Rule R (CAN-9816): stops compiling when main's refusal list and the
 * card's copy of it drift, so every refusal an Apply records has card copy
 * and the card names no refusal main can't record.
 */
export type BotProposalRefusalsMatchCard = Assert<
  Equals<BotProposalRefusalReason, BotProposalCardRefusal>
>;

/**
 * Keeps a Bot proposal that waits for an answer on its own row when its
 * turn folds (CAN-8163), the way an answered question or a sign-in recovery
 * stays in view. The fact comes only from what each proposal card read from
 * main's record (`BotProposalToolCard`); nothing else fetches proposals.
 *
 * By chat, then by proposal ID: true when the chat's card last read a
 * proposal that offered Create Bot, Apply changes, Try again or Undo; false when
 * it offered none (answered, expired, refused for good, or not this chat's
 * or this computer's proposal). A read counts only for the chat whose card
 * made it: a fork's copy of the call reads nothing and folds in the fork
 * alone. A proposal no card in the chat has read in this window is absent.
 */
const useBotProposalReads = create<{
  byChat: Readonly<Record<string, Readonly<Record<string, boolean>>>>;
}>(() => ({ byChat: {} }));

/**
 * The chat, when its person is at this computer: only they answer. A paired
 * computer's chat or a Remote Control session shows the tool call alone.
 */
export function localProposalChat(
  chatId: string | undefined,
): string | undefined {
  return chatId !== undefined &&
    !isPairedComputerId(chatId) &&
    window.api.remoteControl.getContext().mode === 'local'
    ? chatId
    : undefined;
}

const NO_READS: Readonly<Record<string, boolean>> = {};

/**
 * Whether the card for a proposal read from main's record offers Create Bot,
 * Apply changes or Try again: open, open after a refusal another click can
 * get past, or an interrupted accept. Answered, expired, archived and
 * refused-for-good proposals (only Not now left) wait for nothing. A change
 * applied without asking keeps its line while it offers Undo (CAN-9953).
 */
export function botProposalWaitsForAnswer(
  view: BotProposalView | null,
  nowMs: number,
): boolean {
  if (view === null) return false;
  const model = deriveBotProposalCardModel(
    view,
    { pending: null, error: null },
    nowMs,
  );
  return (
    // Open settings on a Bot created without a card waits for nothing.
    (model.undo !== null && view.createdBotId === undefined) ||
    model.actions.some((action) => action.answer === 'accept')
  );
}

/** Records what a proposal card in a chat read from main's record. */
export function noteBotProposalRead(
  chatId: string,
  proposalId: string,
  waits: boolean,
): void {
  const { byChat } = useBotProposalReads.getState();
  const reads = byChat[chatId] ?? NO_READS;
  if (reads[proposalId] === waits) return;
  // Only this chat's entry is replaced, so other chats keep their rule.
  useBotProposalReads.setState({
    byChat: { ...byChat, [chatId]: { ...reads, [proposalId]: waits } },
  });
}

/** What the proposal cards in a chat read, by proposal ID. */
export function botProposalReadsOf(
  chatId: string,
): Readonly<Record<string, boolean>> {
  return useBotProposalReads.getState().byChat[chatId] ?? NO_READS;
}

/**
 * A proposal card's one read of main's record (CAN-8133), and what it
 * records for its chat's fold.
 */
export async function readBotProposalCard(
  card: {
    chatId: string | undefined;
    localChat: string | undefined;
    proposalId: string;
  },
  get: (request: {
    chatId: string;
    proposalId: string;
  }) => Promise<BotProposalView | null>,
  now: () => number,
): Promise<BotProposalView | null> {
  const { chatId, localChat, proposalId } = card;
  if (localChat === undefined) {
    // Another computer's chat shows no card, so its row folds in that chat.
    // A view with no chat (a transcript viewer) folds as before; it records
    // nothing.
    if (chatId !== undefined) noteBotProposalRead(chatId, proposalId, false);
    return null;
  }
  // A failed read throws and records nothing: the row keeps what the last
  // read said (or stays, unread), and the card reads again when it mounts.
  const view = await get({ chatId: localChat, proposalId });
  noteBotProposalRead(
    localChat,
    proposalId,
    botProposalWaitsForAnswer(view, now()),
  );
  return view;
}

/**
 * A bots.propose call keeps its own row unless its card read a proposal that
 * waits for nothing. One no card has read yet keeps it too, so its card can
 * mount and read the record (a reopened chat or an app restart). The same
 * for a routine change that applied without a card, by its undo ID
 * (CAN-9953).
 */
export function botProposalKeepsOwnRow(
  waits: Readonly<Record<string, boolean>>,
  trustedMcpNamespace: string,
): KeepsOwnRow {
  return (block) => {
    const call = [
      block.toolName,
      block.input,
      block.result,
      trustedMcpNamespace,
    ] as const;
    const id =
      readBotProposalToolCall(...call) ??
      readRoutineChangeToolCall(...call)?.undoId;
    return id !== undefined && waits[id] !== false;
  };
}

/**
 * The rule for a chat's proposal rows, from its own cards' reads; undefined
 * with Bots off or for a view with no chat (no change).
 */
export function useBotProposalRows(
  chatId: string | undefined,
): KeepsOwnRow | undefined {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  // The chat's own entry: a read in another chat keeps it, so this chat's
  // rule and its split messages stay as they were.
  const reads = useBotProposalReads((state) =>
    chatId === undefined ? NO_READS : (state.byChat[chatId] ?? NO_READS),
  );
  return useMemo(
    () =>
      botsEnabled && chatId !== undefined
        ? botProposalKeepsOwnRow(reads, brand.tools.namespace)
        : undefined,
    [botsEnabled, chatId, reads],
  );
}
