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
export type BotProposalRefusalsMatchCard = Assert<
  Equals<BotProposalRefusalReason, BotProposalCardRefusal>
>;

const useBotProposalReads = create<{
  byChat: Readonly<Record<string, Readonly<Record<string, boolean>>>>;
}>(() => ({ byChat: {} }));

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
    (model.undo !== null && view.createdBotId === undefined) ||
    model.actions.some((action) => action.answer === 'accept')
  );
}

export function noteBotProposalRead(
  chatId: string,
  proposalId: string,
  waits: boolean,
): void {
  const { byChat } = useBotProposalReads.getState();
  const reads = byChat[chatId] ?? NO_READS;
  if (reads[proposalId] === waits) return;
  useBotProposalReads.setState({
    byChat: { ...byChat, [chatId]: { ...reads, [proposalId]: waits } },
  });
}

export function botProposalReadsOf(
  chatId: string,
): Readonly<Record<string, boolean>> {
  return useBotProposalReads.getState().byChat[chatId] ?? NO_READS;
}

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
    if (chatId !== undefined) noteBotProposalRead(chatId, proposalId, false);
    return null;
  }
  const view = await get({ chatId: localChat, proposalId });
  noteBotProposalRead(
    localChat,
    proposalId,
    botProposalWaitsForAnswer(view, now()),
  );
  return view;
}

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

export function useBotProposalRows(
  chatId: string | undefined,
): KeepsOwnRow | undefined {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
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
