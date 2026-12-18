import { createContext, useContext, useMemo } from 'react';
import {
  readWorkStartToolCall,
  type WorkStart,
} from '@canopy/ui-shared/components/bots';
import { brand } from '@/lib/brand';
import type { DisplayBlock, DisplayMessage } from './types';

/**
 * Work cards a Bot started back to back read as one stack (CAN-9061). A
 * stack is a run of work cards with nothing visible between them, in block
 * order: in one transcript row, or across consecutive rows that hold nothing
 * but work cards. Any visible text, step or other transcript element ends
 * it, and a row with text never joins another row: in a Bot chat it shows a
 * reply glyph that moves its cards right, and its column holds content that
 * a joined width would widen.
 *
 * `workCardStackSlots` is the one place this is decided. The transcript
 * computes it once from the ordered rows it renders (`ChatMessageList` for
 * standalone items, `TurnGroupRenderer` for a turn's rows) and hands each
 * card slot its answer through `WorkCardStackContext`. The stack rules in
 * globals.css read only the slot's own attributes, so a stack looks the same
 * however the rows are wrapped.
 */

export type WorkCardStackPosition = 'single' | 'first' | 'middle' | 'last';

export interface WorkCardStackSlot {
  readonly position: WorkCardStackPosition;
  /**
   * For a card joined to the card above it: `block` when both sit in one
   * row (the row column's gap lies between them), `row` when the card above
   * ends the previous row (the transcript's gap between rows lies between).
   */
  readonly seam?: 'block' | 'row';
}

/** A rendered transcript row, or `null` for a visible element between rows. */
export type WorkCardStackRow = {
  readonly blocks: readonly DisplayBlock[];
} | null;

/**
 * The work a tool call started, when its row shows a work card instead of
 * the tool row. `ToolCallBlock` renders the card from this, and the stack
 * reads the same answer, so they cannot disagree.
 */
export function readWorkCardStart(
  toolName: string,
  input: string,
  result: { readonly output: string; readonly isError: boolean } | undefined,
  botsEnabled: boolean,
): WorkStart | null {
  return botsEnabled
    ? readWorkStartToolCall(toolName, input, result, brand.tools.namespace)
    : null;
}

/**
 * The one "renders nothing" rule for transcript rows: blank thinking, and
 * blank text with no card or notice of its own (streaming artifacts).
 * `ChatMessageItem` mounts no element for such a block, and no row at all
 * when every block is one (`rowRendersNothing`); the work card stack skips
 * exactly the same blocks and rows, so a stack never joins over a mounted
 * element. Anything this calls visible may still render nothing, which only
 * ends a stack early.
 */
export function rendersNothing(block: DisplayBlock): boolean {
  if (block.type === 'thinking') return block.text.trim().length === 0;
  return (
    block.type === 'text' &&
    block.text.trim().length === 0 &&
    block.providerErrorDetails === undefined &&
    block.errorCode === undefined &&
    block.asyncQuestionAnswer === undefined &&
    block.verbatim !== true &&
    block.modelAccessFailure === undefined &&
    block.authFailure === undefined &&
    block.authFailures === undefined
  );
}

/** A row `ChatMessageItem` mounts nothing for: every block renders nothing. */
export function rowRendersNothing(blocks: readonly DisplayBlock[]): boolean {
  return blocks.every(rendersNothing);
}

/**
 * One card per task in a turn (CAN-10391). A Bot that starts code work makes
 * a worktree, its chat and its first message: three calls that all name one
 * task. The first card for a task is the *host*; every later work card in
 * the same turn that names that task is a *guest*: it stays an ordinary tool
 * row (folding into the turn's steps like any other call), and the host
 * card shows what the guests added: the chat (so it opens and tracks it),
 * the first given title, the branch, and Queued when any of them queued.
 *
 * `workCardFolds` is the one place this is decided. `TurnGroupRenderer`
 * computes it once from the turn's own messages and hands it to every
 * reader through `WorkCardFoldContext`: `ToolCallBlock` (card or tool row),
 * `workCardStackSlots` and `useWorkStartRows` (guests are not cards).
 * Workflow runs and work naming no task never fold. Standalone transcript
 * rows and sub-transcripts get no folds: one card per call, as before.
 */
export interface WorkCardFolds {
  /** Tool use ids of guest calls: shown as tool rows, not cards. */
  readonly guests: ReadonlySet<string>;
  /** Each host card's work with its guests merged in, by tool use id. */
  readonly hosts: ReadonlyMap<string, WorkStart>;
}

export const NO_WORK_CARD_FOLDS: WorkCardFolds = {
  guests: new Set(),
  hosts: new Map(),
};

function taskKey(work: WorkStart): string | null {
  if (work.kind === 'workflow-run' || work.taskId === null) return null;
  if (work.botId !== null) return `bot:${work.botId}:${work.taskId}`;
  return work.projectId === null
    ? null
    : `project:${work.projectId}:${work.taskId}`;
}

function mergeWork(host: WorkStart, guests: readonly WorkStart[]): WorkStart {
  const members = [host, ...guests];
  const given = members.find((work) => work.titleGiven);
  return {
    ...host,
    // A message preview never names a task: without a given title the
    // host's own fallback (or the worktree's sidebar name) stays.
    title: given?.title ?? host.title,
    titleGiven: given !== undefined,
    chatId: members.find((work) => work.chatId !== null)?.chatId ?? null,
    branch: members.find((work) => work.branch !== null)?.branch ?? null,
    receiptStatus: members.some((work) => work.receiptStatus === 'queued')
      ? 'queued'
      : 'started',
  };
}

/** Hosts and guests among a turn's messages, in block order. */
export function workCardFolds(
  messages: readonly DisplayMessage[],
  botsEnabled: boolean,
): WorkCardFolds {
  if (!botsEnabled) return NO_WORK_CARD_FOLDS;
  const tasks = new Map<
    string,
    { hostId: string; host: WorkStart; guests: WorkStart[] }
  >();
  const guests = new Set<string>();
  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.type !== 'tool_use') continue;
      const work = readWorkCardStart(
        block.toolName,
        block.input,
        block.result,
        botsEnabled,
      );
      const key = work === null ? null : taskKey(work);
      if (work === null || key === null) continue;
      const task = tasks.get(key);
      if (task === undefined) {
        tasks.set(key, { hostId: block.toolUseId, host: work, guests: [] });
      } else if (task.hostId !== block.toolUseId) {
        task.guests.push(work);
        guests.add(block.toolUseId);
      }
    }
  }
  if (guests.size === 0) return NO_WORK_CARD_FOLDS;
  const hosts = new Map<string, WorkStart>();
  for (const task of tasks.values()) {
    if (task.guests.length > 0)
      hosts.set(task.hostId, mergeWork(task.host, task.guests));
  }
  return { guests, hosts };
}

/**
 * The folds for a turn's messages, keyed by their content, so a streaming
 * delta that changes no card keeps the same object (and the same
 * `keepsOwnRow` built from it).
 */
export function useWorkCardFolds(
  messages: readonly DisplayMessage[],
  botsEnabled: boolean,
): WorkCardFolds {
  const folds = useMemo(
    () => workCardFolds(messages, botsEnabled),
    [messages, botsEnabled],
  );
  const signature = useMemo(
    () => JSON.stringify([[...folds.guests], [...folds.hosts]]),
    [folds],
  );
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by content
  return useMemo(() => folds, [signature]);
}

export const WorkCardFoldContext =
  createContext<WorkCardFolds>(NO_WORK_CARD_FOLDS);

/**
 * The card a tool call shows given its turn's folds: a guest shows none, a
 * host shows its merged work.
 */
export function foldedWorkCard(
  toolUseId: string | undefined,
  work: WorkStart | null,
  folds: WorkCardFolds,
): WorkStart | null {
  if (work === null || toolUseId === undefined) return work;
  if (folds.guests.has(toolUseId)) return null;
  return folds.hosts.get(toolUseId) ?? work;
}

function workCardId(
  block: DisplayBlock,
  botsEnabled: boolean,
  folds: WorkCardFolds,
): string | null {
  return block.type === 'tool_use' &&
    !folds.guests.has(block.toolUseId) &&
    readWorkCardStart(
      block.toolName,
      block.input,
      block.result,
      botsEnabled,
    ) !== null
    ? block.toolUseId
    : null;
}

/**
 * The row `ChatMessageItem` renders for a message, as the stack sees it: a
 * prompt's bubble, a Bot's silent note or a visual-only row renders
 * something other than its blocks, so it ends a stack.
 */
export function workCardStackRow(
  message: DisplayMessage,
  visualOnly = false,
): WorkCardStackRow {
  if (visualOnly) return null;
  if (message.role === 'assistant' && message.silent === true) return null;
  if (
    message.role === 'user' &&
    !message.blocks.some(
      (block) => block.type === 'text' && block.asyncQuestionAnswer,
    )
  ) {
    return null;
  }
  return { blocks: message.blocks };
}

/**
 * Whether a message row draws nothing on screen: the renderer's own check
 * (`rowRendersNothing`). A prompt's bubble, a Bot's silent note and a
 * visual-only row always draw. Agent-sent runs skip such a row in a turn's
 * body and between standalone items alike (`agentSentDrawnRows`), so a
 * blank row never splits a run that looks unbroken.
 */
export function rowDrawsNothing(
  message: DisplayMessage,
  visualOnly = false,
): boolean {
  const row = workCardStackRow(message, visualOnly);
  return row !== null && rowRendersNothing(row.blocks);
}

/**
 * A standalone transcript item's row. Its wrapper mounts, and takes a gap in
 * the transcript, even when its message renders nothing, so such an item
 * ends a stack instead of being skipped.
 */
export function standaloneWorkCardStackRow(
  message: DisplayMessage,
): WorkCardStackRow {
  const row = workCardStackRow(message);
  return row !== null && rowRendersNothing(row.blocks) ? null : row;
}

const NO_SLOTS: ReadonlyMap<string, WorkCardStackSlot> = new Map();

/**
 * Each work card's place in its stack, by tool use id, from the transcript
 * rows in render order. A block that renders nothing is skipped, and so is
 * a row whose blocks all render nothing (it mounts no element).
 */
export function workCardStackSlots(
  rows: readonly WorkCardStackRow[],
  botsEnabled: boolean,
  folds: WorkCardFolds = NO_WORK_CARD_FOLDS,
): ReadonlyMap<string, WorkCardStackSlot> {
  if (!botsEnabled) return NO_SLOTS;
  const slots = new Map<string, WorkCardStackSlot>();
  let stack: { id: string; seam?: 'block' | 'row' }[] = [];
  const flush = (): void => {
    const last = stack.length - 1;
    stack.forEach((card, index) => {
      slots.set(card.id, {
        position:
          last === 0
            ? 'single'
            : index === 0
              ? 'first'
              : index === last
                ? 'last'
                : 'middle',
        ...(index > 0 && card.seam !== undefined ? { seam: card.seam } : {}),
      });
    });
    stack = [];
  };
  let previousRowCardsOnly = false;
  for (const row of rows) {
    if (row === null) {
      flush();
      previousRowCardsOnly = false;
      continue;
    }
    if (rowRendersNothing(row.blocks)) continue;
    const visible = row.blocks.filter((block) => !rendersNothing(block));
    const ids = visible.map((block) => workCardId(block, botsEnabled, folds));
    const cardsOnly = ids.every((id) => id !== null);
    if (!(cardsOnly && previousRowCardsOnly)) flush();
    ids.forEach((id, index) => {
      if (id === null) {
        flush();
        return;
      }
      stack.push(
        stack.length === 0
          ? { id }
          : { id, seam: index === 0 ? 'row' : 'block' },
      );
    });
    previousRowCardsOnly = cardsOnly;
  }
  flush();
  return slots;
}

/**
 * Stack slots for memoized rows, keyed by their content, so a streaming
 * delta that leaves every card's place unchanged keeps the same map and
 * re-renders no card.
 */
export function useWorkCardStackSlots(
  rows: readonly WorkCardStackRow[],
  botsEnabled: boolean,
  folds: WorkCardFolds = NO_WORK_CARD_FOLDS,
): ReadonlyMap<string, WorkCardStackSlot> {
  const slots = useMemo(
    () => workCardStackSlots(rows, botsEnabled, folds),
    [rows, botsEnabled, folds],
  );
  const signature = useMemo(() => JSON.stringify([...slots]), [slots]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by content
  return useMemo(() => slots, [signature]);
}

export const WorkCardStackContext =
  createContext<ReadonlyMap<string, WorkCardStackSlot>>(NO_SLOTS);

const SINGLE: WorkCardStackSlot = { position: 'single' };

/** The slot attributes the stack rules in globals.css read. */
export function useWorkCardStackAttributes(
  toolUseId: string | undefined,
): Record<string, string> {
  const slots = useContext(WorkCardStackContext);
  const slot =
    (toolUseId === undefined ? undefined : slots.get(toolUseId)) ?? SINGLE;
  return {
    'data-work-card-stack': slot.position,
    ...(slot.seam !== undefined ? { 'data-work-card-seam': slot.seam } : {}),
  };
}
