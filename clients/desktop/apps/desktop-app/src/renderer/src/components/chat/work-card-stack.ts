import { createContext, useContext, useMemo } from 'react';
import {
  readWorkStartToolCall,
  type WorkStart,
} from '@canopy/ui-shared/components/bots';
import { brand } from '@/lib/brand';
import type { DisplayBlock, DisplayMessage } from './types';

export type WorkCardStackPosition = 'single' | 'first' | 'middle' | 'last';

export interface WorkCardStackSlot {
  readonly position: WorkCardStackPosition;
  readonly seam?: 'block' | 'row';
}

export type WorkCardStackRow = {
  readonly blocks: readonly DisplayBlock[];
} | null;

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

export function rowRendersNothing(blocks: readonly DisplayBlock[]): boolean {
  return blocks.every(rendersNothing);
}

export interface WorkCardFolds {
  readonly guests: ReadonlySet<string>;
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
    title: given?.title ?? host.title,
    titleGiven: given !== undefined,
    chatId: members.find((work) => work.chatId !== null)?.chatId ?? null,
    branch: members.find((work) => work.branch !== null)?.branch ?? null,
    receiptStatus: members.some((work) => work.receiptStatus === 'queued')
      ? 'queued'
      : 'started',
  };
}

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

export function rowDrawsNothing(
  message: DisplayMessage,
  visualOnly = false,
): boolean {
  const row = workCardStackRow(message, visualOnly);
  return row !== null && rowRendersNothing(row.blocks);
}

export function standaloneWorkCardStackRow(
  message: DisplayMessage,
): WorkCardStackRow {
  const row = workCardStackRow(message);
  return row !== null && rowRendersNothing(row.blocks) ? null : row;
}

const NO_SLOTS: ReadonlyMap<string, WorkCardStackSlot> = new Map();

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
