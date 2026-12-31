import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { isBotId, type BotId } from '@canopy/protocol/chat-targets';
import { writeFileAtomically } from '../lib/atomic-file';
import { getDataDir } from '../lib/paths';
import { logMainProcessWarn } from '../lib/main-process-logging';

export const HELD_START_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

interface HeldRowBase {
  readonly v: 1 | 2;
  readonly botId: BotId;
  readonly seq: number;
  readonly heldAt: number;
  readonly projectId: string;
  readonly taskId: string;
}

export interface HeldMessage {
  readonly source: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  };
  readonly chatId: string;
  readonly text: string;
  readonly commandId: string;
  readonly userMessageId: string;
  readonly botModeOrigins: unknown;
  readonly queueForSetup?: true;
}

export type HeldBotStart = HeldRowBase & HeldMessage;

export type HeldBotTask = HeldRowBase & {
  readonly [K in keyof HeldMessage]?: undefined;
};

export type HeldRow = HeldBotStart | HeldBotTask;

export const hasHeldMessage = (row: HeldRow): row is HeldBotStart =>
  row.userMessageId !== undefined;

const FILE = 'bot-held-starts.json';
let rows: HeldRow[] | undefined;
let edits: Promise<void> = Promise.resolve();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

function parseRow(value: unknown, now: number): HeldRow | undefined {
  if (!isRecord(value) || (value.v !== 1 && value.v !== 2)) return undefined;
  const v: 1 | 2 = value.v === 1 ? 1 : 2;
  const { botId, seq, heldAt, projectId, taskId } = value;
  if (
    typeof botId !== 'string' ||
    !isBotId(botId) ||
    typeof seq !== 'number' ||
    !Number.isSafeInteger(seq) ||
    typeof heldAt !== 'number' ||
    !Number.isFinite(heldAt) ||
    now - heldAt > HELD_START_MAX_AGE_MS ||
    !isText(projectId) ||
    !isText(taskId)
  )
    return undefined;
  const base = { v, botId, seq, heldAt, projectId, taskId };
  const fields = [
    'source',
    'chatId',
    'text',
    'commandId',
    'userMessageId',
    'botModeOrigins',
    'queueForSetup',
  ];
  if (v === 2 && fields.every((field) => value[field] === undefined))
    return base;
  const { source, chatId, text, commandId, userMessageId } = value;
  if (
    !isRecord(source) ||
    !isText(source.projectId) ||
    !isText(source.worktreeId) ||
    !isText(source.chatId) ||
    !isText(chatId) ||
    !isText(text) ||
    !isText(commandId) ||
    !isText(userMessageId) ||
    (value.queueForSetup !== undefined &&
      (v !== 2 || value.queueForSetup !== true))
  )
    return undefined;
  return {
    ...base,
    source: {
      projectId: source.projectId,
      worktreeId: source.worktreeId,
      chatId: source.chatId,
    },
    chatId,
    text,
    commandId,
    userMessageId,
    botModeOrigins: value.botModeOrigins,
    ...(value.queueForSetup === true ? { queueForSetup: true as const } : {}),
  };
}

async function load(): Promise<HeldRow[]> {
  if (rows) return rows;
  const path = join(getDataDir(), FILE);
  let text: string | undefined;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (!(isRecord(error) && error.code === 'ENOENT')) throw error;
  }
  let parsed: unknown = [];
  if (text !== undefined) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (!Array.isArray(parsed)) {
      await writeFileAtomically(`${path}.unreadable-${Date.now()}`, text);
      logMainProcessWarn(
        '[bot-held-starts] Set aside an unreadable store; holding starts afresh.',
      );
      parsed = [];
    }
  }
  if (rows) return rows;
  const now = Date.now();
  const list = Array.isArray(parsed) ? parsed : [];
  const kept = list.flatMap((value: unknown) => {
    const row = parseRow(value, now);
    return row ? [row] : [];
  });
  if (kept.length !== list.length)
    logMainProcessWarn(
      `[bot-held-starts] Dropped ${list.length - kept.length} expired or invalid held starts.`,
    );
  rows = kept.sort(byHeldOrder);
  return rows;
}

const changeListeners = new Set<() => void>();

export function onHeldStartsChanged(listener: () => void): () => void {
  changeListeners.add(listener);
  return (): void => {
    changeListeners.delete(listener);
  };
}

export function notifyHeldStartsChanged(): void {
  for (const listener of [...changeListeners]) {
    try {
      listener();
    } catch (error) {
      logMainProcessWarn('[bot-held-starts] A change listener failed:', error);
    }
  }
}

function edit(
  change: (saved: readonly HeldRow[]) => HeldRow[] | undefined,
): Promise<void> {
  const run = edits.then(async () => {
    const next = change(await load());
    if (next === undefined) return;
    await writeFileAtomically(join(getDataDir(), FILE), JSON.stringify(next));
    rows = next;
    notifyHeldStartsChanged();
  });
  edits = run.catch(() => undefined);
  return run;
}

const byHeldOrder = (a: HeldRow, b: HeldRow): number =>
  a.heldAt - b.heldAt || a.seq - b.seq;

export async function listHeldStarts(): Promise<readonly HeldRow[]> {
  const saved = await load();
  const now = Date.now();
  const live = saved.filter((row) => now - row.heldAt <= HELD_START_MAX_AGE_MS);
  if (live.length !== saved.length) {
    logMainProcessWarn('[bot-held-starts] A held start expired unsent.');
    void edit((current) =>
      current.filter((row) => now - row.heldAt <= HELD_START_MAX_AGE_MS),
    ).catch(() => undefined);
  }
  return live;
}

export function addHeldStart(
  row: Omit<HeldBotStart, 'v' | 'seq'> | Omit<HeldRowBase, 'v' | 'seq'>,
): Promise<void> {
  return edit((saved) => {
    const seq = saved.reduce((top, held) => Math.max(top, held.seq), 0) + 1;
    const { botId, heldAt, projectId, taskId } = row;
    const added: HeldRow =
      'userMessageId' in row
        ? { ...row, v: row.queueForSetup ? 2 : 1, seq }
        : { v: 2, botId, seq, heldAt, projectId, taskId };
    return [...saved, added].sort(byHeldOrder);
  });
}

export function removeHeldStart(
  isTask: (row: HeldRow) => boolean,
): Promise<void> {
  return edit((saved) =>
    saved.some(isTask) ? saved.filter((row) => !isTask(row)) : undefined,
  );
}

export async function completeHeldTask(
  isTask: (row: HeldRow) => boolean,
  message: HeldMessage,
): Promise<'held' | 'has_message' | 'absent'> {
  let result: 'held' | 'has_message' | 'absent' = 'absent';
  await edit((saved) => {
    const row = saved.find(isTask);
    if (!row) return undefined;
    result = hasHeldMessage(row) ? 'has_message' : 'held';
    if (result !== 'held') return undefined;
    return saved.map((held) =>
      held === row ? { ...row, ...message, v: 2 as const } : held,
    );
  });
  return result;
}

export async function releaseHeldTask(
  isTask: (row: HeldRow) => boolean,
): Promise<boolean> {
  let released = false;
  await edit((saved) => {
    const row = saved.find(isTask);
    if (!row || hasHeldMessage(row)) return undefined;
    released = true;
    return saved.filter((held) => held !== row);
  });
  return released;
}
