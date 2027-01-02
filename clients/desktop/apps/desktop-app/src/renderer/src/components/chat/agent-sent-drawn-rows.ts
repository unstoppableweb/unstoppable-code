import { agentSentRunFooterId, type AgentSentRuns } from '@canopy/ui-shared';
import type { BotSilentRun } from '@canopy/ui-shared/lib/bot-silent-runs';
import type { TranscriptStickySection } from './transcriptStickySections';
import type { CleanStepSegment } from './tool-step-groups';
import type {
  DisplayMessage,
  TurnGroup,
  TurnGroupOrMessage,
  TurnMessage,
} from './types';
import { agentSentReadKeyMessageId } from './user-message-presentation';
import { rowDrawsNothing } from './work-card-stack';

export interface AgentSentDrawnRowsState {
  readonly pinUserMessages: boolean;
  readonly forkDividerIndex: number | null;
  readonly silentRuns: ReadonlyMap<string, BotSilentRun>;
  readonly silentRunOpen: (run: BotSilentRun) => boolean;
  readonly turnReverted: (group: TurnGroup) => boolean;
}

export function agentSentDrawnRows(
  sections: readonly TranscriptStickySection[],
  state: AgentSentDrawnRowsState,
): (TurnMessage | null)[] {
  const rows: (TurnMessage | null)[] = [];
  const turnRows = (group: TurnGroup, hidePrompt: boolean): void => {
    if (!hidePrompt && !state.turnReverted(group)) rows.push(group.userMessage);
    rows.push(null);
  };
  for (const section of sections) {
    const pinned = state.pinUserMessages ? section.stickyGroup : undefined;
    if (pinned) rows.push(null, pinned.userMessage, null);
    section.items.forEach((item, offset) => {
      const index = section.startIndex + offset;
      if (index === 0) rows.push(null);
      if (item.kind !== 'turn-group') {
        if (!rowDrawsNothing(item.message)) rows.push(item.message);
      } else {
        const run = state.silentRuns.get(item.userMessage.id);
        const open = run === undefined || state.silentRunOpen(run);
        if (run !== undefined && run.headId === item.userMessage.id) {
          rows.push(null);
        }
        if (open) turnRows(item, item === pinned);
      }
      if (index === state.forkDividerIndex) rows.push(null);
    });
  }
  return rows;
}

export function agentSentBodyRows(
  segments: readonly CleanStepSegment[],
  rendersVisualOnly: (message: DisplayMessage) => boolean,
): (DisplayMessage | null)[] {
  return segments.flatMap((segment) => {
    if (segment.kind !== 'message') return [null];
    const visualOnly = rendersVisualOnly(segment.message);
    if (rowDrawsNothing(segment.message, visualOnly)) return [];
    return [visualOnly ? null : segment.message];
  });
}

export function readAloudHolders(
  items: readonly TurnGroupOrMessage[],
): ReadonlyMap<string, string> {
  const holders = new Map<string, string>();
  for (const item of items) {
    if (item.kind !== 'turn-group') {
      holders.set(item.message.id, item.message.id);
      continue;
    }
    const turnId = item.userMessage.id;
    holders.set(turnId, turnId);
    for (const message of item.assistantMessages) {
      holders.set(message.id, turnId);
    }
  }
  return holders;
}

export function readAloudHolder(
  holders: ReadonlyMap<string, string>,
  key: string | null,
): string | undefined {
  return key === null
    ? undefined
    : holders.get(agentSentReadKeyMessageId(key) ?? key);
}

export function readAloudFooterHolder(
  holders: ReadonlyMap<string, string>,
  runs: AgentSentRuns,
  key: string | null,
): string | undefined {
  if (key === null) return undefined;
  const messageId = agentSentReadKeyMessageId(key) ?? key;
  return holders.get(agentSentRunFooterId(runs, messageId));
}

export function sectionIndexOfItem(
  sections: readonly TranscriptStickySection[],
  itemId: string | undefined,
): number {
  if (itemId === undefined) return -1;
  return sections.findIndex((section) =>
    section.items.some(
      (item) =>
        (item.kind === 'turn-group' ? item.userMessage.id : item.message.id) ===
        itemId,
    ),
  );
}
