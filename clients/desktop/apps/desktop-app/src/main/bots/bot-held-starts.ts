import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { isBotId, type BotId } from '@canopy/protocol/chat-targets';
import { writeFileAtomically } from '../lib/atomic-file';
import { getDataDir } from '../lib/paths';
import { logMainProcessWarn } from '../lib/main-process-logging';

/**
 * CAN-10290: Bot tasks held at their Bot's work limit, and their first
 * messages. This module is the store's only reader and writer. A row is
 * durable before the creation's receipt returns. Rows are versioned and read
 * against a closed shape; a row that does not match is dropped at read, and a
 * row older than {@link HELD_START_MAX_AGE_MS} expires there. A `v: 2` row
 * may have no message yet (a held worktree, S2a): its message fields are all
 * present or all absent. An older app drops `v: 2` rows at read.
 */

/** A held first message waits at most this long, then is dropped. */
export const HELD_START_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

interface HeldRowBase {
  readonly v: 1 | 2;
  readonly botId: BotId;
  /** Order of holding, per store: the oldest starts first. */
  readonly seq: number;
  readonly heldAt: number;
  /** The held task. */
  readonly projectId: string;
  readonly taskId: string;
}

/** A held task's first message, as the Bot sent it. */
export interface HeldMessage {
  /** The Bot's own chat that sent it: the send's sender. */
  readonly source: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  };
  /** The task's chat it goes to. */
  readonly chatId: string;
  readonly text: string;
  /** Fixed at hold time so a replay is found, never sent twice. */
  readonly commandId: string;
  readonly userMessageId: string;
  /** The sending turn's Bot mode origins, captured at hold time. */
  readonly botModeOrigins: unknown;
  /** A code task's message waits for its worktree's setup. */
  readonly queueForSetup?: true;
}

/** A held task with its first message: sent when a slot frees. */
export type HeldBotStart = HeldRowBase & HeldMessage;

/** A held task whose first message has not come yet (S2a). */
export type HeldBotTask = HeldRowBase & {
  readonly [K in keyof HeldMessage]?: undefined;
};

export type HeldRow = HeldBotStart | HeldBotTask;

export const hasHeldMessage = (row: HeldRow): row is HeldBotStart =>
  row.userMessageId !== undefined;

const FILE = 'bot-held-starts.json';
/** The saved rows: assigned only from a read or after a write is on disk. */
let rows: HeldRow[] | undefined;
/** Store edits run one at a time, each from the last saved rows. */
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
  // A v2 row's message is all there or all absent.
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

/**
 * The saved rows. Only a missing file is an empty store. Any other read
 * error rejects and caches nothing, so no write can replace a store that
 * was not read. Content that is not a list is set aside under a new name
 * before the store starts empty, so its rows are kept for inspection.
 */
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

/**
 * CAN-10290 S3: notifies after each edit is on disk, and after a Bot's Work
 * at once is saved, so every window reads the waiting tasks again.
 */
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

/**
 * Applies `change` to the saved rows and writes the result; readers see it
 * only once it is on disk. A change that returns undefined writes nothing.
 * A failed write leaves the saved rows as they were.
 */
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

/** Held order: when each hold was decided, then when it was written. */
const byHeldOrder = (a: HeldRow, b: HeldRow): number =>
  a.heldAt - b.heldAt || a.seq - b.seq;

/**
 * Every live held start that is on disk, oldest first. Rejects when the
 * store can't be read.
 */
export async function listHeldStarts(): Promise<readonly HeldRow[]> {
  const saved = await load();
  const now = Date.now();
  const live = saved.filter((row) => now - row.heldAt <= HELD_START_MAX_AGE_MS);
  if (live.length !== saved.length) {
    logMainProcessWarn('[bot-held-starts] A held start expired unsent.');
    // Not awaited: a reader may hold a Bot's lock (CAN-10101).
    void edit((current) =>
      current.filter((row) => now - row.heldAt <= HELD_START_MAX_AGE_MS),
    ).catch(() => undefined);
  }
  return live;
}

/**
 * Adds a held row, ordered by `heldAt` (when the hold was decided); resolves
 * once it is on disk, and only then can a pass see it.
 */
export function addHeldStart(
  row: Omit<HeldBotStart, 'v' | 'seq'> | Omit<HeldRowBase, 'v' | 'seq'>,
): Promise<void> {
  return edit((saved) => {
    const seq = saved.reduce((top, held) => Math.max(top, held.seq), 0) + 1;
    const { botId, heldAt, projectId, taskId } = row;
    // A held cowork start (S1) stays v1, so an older app keeps it.
    const added: HeldRow =
      'userMessageId' in row
        ? { ...row, v: row.queueForSetup ? 2 : 1, seq }
        : { v: 2, botId, seq, heldAt, projectId, taskId };
    return [...saved, added].sort(byHeldOrder);
  });
}

/** Removes a task's held row; resolves once it is on disk. */
export function removeHeldStart(
  isTask: (row: HeldRow) => boolean,
): Promise<void> {
  return edit((saved) =>
    saved.some(isTask) ? saved.filter((row) => !isTask(row)) : undefined,
  );
}

/**
 * R13: sets a held task's first message, only if it has none yet, in one
 * store edit. `absent` when the task has no row (it was released).
 */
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

/**
 * R14: removes a held task's row only while it still has no message.
 * Resolves false when a message came first, and the row stays.
 */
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
