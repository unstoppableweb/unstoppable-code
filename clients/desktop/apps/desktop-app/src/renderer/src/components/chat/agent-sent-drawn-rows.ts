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

/** What decides which top-level rows the transcript draws now. */
export interface AgentSentDrawnRowsState {
  /** The sticky header shows each section's head prompt (`PinUserMessagesContext`). */
  readonly pinUserMessages: boolean;
  /** The item a fork link follows; -1 or null for none. */
  readonly forkDividerIndex: number | null;
  /** Bot silent runs by member turn id (`findBotSilentRuns`). */
  readonly silentRuns: ReadonlyMap<string, BotSilentRun>;
  /** Whether a silent run shows its turns now; the same test its fold line uses. */
  readonly silentRunOpen: (run: BotSilentRun) => boolean;
  /** Whether a turn renders as reverted; the same test its renderer gets. */
  readonly turnReverted: (group: TurnGroup) => boolean;
}

/**
 * The transcript's top-level message rows as drawn now, in draw order, for
 * agent-sent runs (`agentSentRuns`). `null` is anything between two message
 * bubbles: a turn's body and footer, a Bot silent run's fold line, a fork
 * link, or a sticky header's edges. A turn a closed silent run folds away
 * draws nothing, so its prompt never joins or ends a run. A prompt pinned in
 * the sticky header stands alone: it stays on screen while the rows around
 * it scroll away, so it keeps its own line and footer. A reverted turn
 * draws as a folded bar by default, and only the turn knows whether its bar
 * is open, so its prompt never joins a run: the turn ends the runs on either
 * side, and the prompt keeps its own line and footer when the bar opens.
 * A row that draws nothing (`rowDrawsNothing`) is skipped: it neither joins
 * nor ends a run. Messages inside a turn's body group in `TurnGroupRenderer`,
 * under that turn's own fold, by the same rule.
 */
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

/**
 * A turn body's rows as drawn now, after the turn's fold, for its own
 * agent-sent runs: each message segment is a row, a row that draws nothing
 * (`rowDrawsNothing`) is skipped, and a visual-only row or a step group is
 * `null` and ends a run.
 */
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

/**
 * Every message a Read aloud key can name, by message id, mapped to the
 * transcript item that draws it (its turn id, or a standalone message's
 * own id): a turn's prompt, the messages in its body (steers among them)
 * and the turn id itself, which its reply footer reads under. This is the
 * one "holds the active Read aloud key" test (`readAloudHolder`).
 *
 * While a reading plays, its Stop stays reachable. Stop renders in the
 * footer of the last drawn message of the run that holds the key's message,
 * so two things must stay true:
 *
 * - Folds change which rows are drawn. Each fold keeps the item that holds
 *   the key drawn, so the key's message stays in its run and that run's last
 *   drawn footer answers to the key; if the later members fold away, the
 *   key's own message ends the run and shows Stop itself. The folds are the
 *   Bot silent-run fold (`ChatMessageList` `isSilentRunOpen`), a turn's own
 *   "Worked for" fold (`collapsedTurnMessages` in `TurnGroupRenderer`) and
 *   its reverted bar (`revertedFolded` in `TurnGroupRenderer`).
 * - The windowed transcript unmounts sections without changing rows. It
 *   keeps both the section that holds the key and the section that draws
 *   the run's footer (`readAloudFooterHolder`) mounted; a same-sender
 *   message appended to the run moves that footer, possibly into the next
 *   section.
 *
 * Step groups never hold a user message (`tool-step-groups`), and a turn's
 * prompt and footer never fold.
 */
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

/**
 * The item of `holders` that holds the Read aloud `key`, if any. An
 * agent-sent key names its message, any other key a turn's reply footer.
 */
export function readAloudHolder(
  holders: ReadonlyMap<string, string>,
  key: string | null,
): string | undefined {
  return key === null
    ? undefined
    : holders.get(agentSentReadKeyMessageId(key) ?? key);
}

/**
 * The item that draws the footer, and so the Stop, of the run holding the
 * Read aloud `key`'s message, if any (see `readAloudHolders`). A reply key
 * (a turn id) and a message in no top-level run map to their own item.
 * `runs` are the top-level runs; a turn body's runs end inside that turn.
 */
export function readAloudFooterHolder(
  holders: ReadonlyMap<string, string>,
  runs: AgentSentRuns,
  key: string | null,
): string | undefined {
  if (key === null) return undefined;
  const messageId = agentSentReadKeyMessageId(key) ?? key;
  return holders.get(agentSentRunFooterId(runs, messageId));
}

/** The sticky section that draws item `itemId`, or -1. */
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
