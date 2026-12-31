import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';
import { formatPendingInstructionBlock } from './terminal-transcript-merge';

type PendingInstruction = NonNullable<
  PersistedChatTab['pendingSystemInstructions']
>[number];

export type ContinuedFrom = NonNullable<PersistedChatTab['forkedFrom']> & {
  readonly handoffSummary?: string;
};

export function keptHandoffSummary(
  tab: Pick<PersistedChatTab, 'forkedFrom'>,
): string | undefined {
  const from: ContinuedFrom | undefined = tab.forkedFrom;
  return from?.handoffSummary;
}

export function deliveredInstructions(
  tab: Pick<PersistedChatTab, 'pendingSystemInstructions' | 'forkedFrom'>,
  delivered: readonly PendingInstruction[],
):
  | {
      readonly pendingSystemInstructions: PendingInstruction[] | null;
      readonly forkedFrom?: ContinuedFrom;
    }
  | undefined {
  const waiting = tab.pendingSystemInstructions ?? [];
  const taken = waiting.filter(({ id, text }) =>
    delivered.some((sent) => sent.id === id && sent.text === text),
  );
  if (taken.length === 0) return undefined;
  const remaining = waiting.filter((each) => !taken.includes(each));
  const summary = taken.find(isContinuationHandoff)?.text;
  return {
    pendingSystemInstructions: remaining.length > 0 ? remaining : null,
    ...(summary !== undefined &&
      tab.forkedFrom?.continuedFromProvider !== undefined && {
        forkedFrom: { ...tab.forkedFrom, handoffSummary: summary },
      }),
  };
}

export function isContinuationHandoff({
  text,
}: Pick<PendingInstruction, 'text'>): boolean {
  return text.startsWith('[SESSION HANDOFF]');
}

export function waitingContinuationHandoff(
  tab: Pick<PersistedChatTab, 'pendingSystemInstructions'>,
): string | null {
  return (
    formatPendingInstructionBlock(
      tab.pendingSystemInstructions?.filter(isContinuationHandoff),
    ) || null
  );
}
