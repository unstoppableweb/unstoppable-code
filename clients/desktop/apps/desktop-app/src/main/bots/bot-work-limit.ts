import type { BotId } from '@canopy/protocol/chat-targets';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  isBotProjectId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { randomUUID } from 'node:crypto';
import { BOT_WORK_AT_ONCE_DEFAULT } from '@canopy/protocol/canopy-core';
import { readTaskCreator } from '@canopy/desktop-shared/lib/task-creator';
import {
  COWORK_HOME_WORKTREE_ID,
  type SidebarItem,
  type TaskCreator,
} from '@canopy/desktop-shared/types';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readBotSettings } from './bot-settings';
import { getActivePipelineExecutionHandles } from '../pipelines/pipeline-execution-registry';
import { readTaskChatActivity } from '../project-discovery/runtime-state';
import {
  addHeldStart,
  completeHeldTask,
  hasHeldMessage,
  listHeldStarts,
  notifyHeldStartsChanged,
  releaseHeldTask,
  removeHeldStart,
  type HeldBotStart,
  type HeldMessage,
  type HeldRow,
} from './bot-held-starts';
import {
  readProjectEntries,
  readProjectInventory,
  readProjectWorktrees,
} from '../project-discovery/sources';

/**
 * CAN-10092: how many tasks a Bot runs at once. This module is the one place
 * that counts a Bot's active tasks, compares them with its limit, reserves a
 * slot and refuses a start. The creation primitives that stamp a Bot creator
 * (`createAdmittedWorktree`, `createWorkEntry`) call {@link admitBotStart}.
 * Design and race table: the CAN-10092 PR description.
 */

/** A new task counts until its first chat settles, for at most this long. */
export const BOT_START_GRACE_MS = 2 * 60_000;
/** A start that never settles gives its slot back after this long. */
export const BOT_RESERVATION_TTL_MS = 10 * 60_000;
/** An admission read that takes longer is refused, freeing the Bot's lock. */
export const BOT_ADMISSION_READ_DEADLINE_MS = 30_000;

/**
 * Fixed refusal: only the Bot's own limit varies; nothing from the request.
 * It names the limit, not a count: after the limit is lowered more tasks
 * than the limit may still be running (CAN-10100).
 */
export function botWorkLimitMessage(limit: number): string {
  return `This Bot is at its limit of ${limit} ${
    limit === 1 ? 'task' : 'tasks'
  } at once. It can start another when one finishes.`;
}

export class BotWorkLimitError extends Error {
  constructor(readonly limit: number) {
    super(botWorkLimitMessage(limit));
  }
}

/** CAN-10101: the admission read outlived its deadline; nothing was reserved. */
export class BotAdmissionReadTimeoutError extends Error {
  constructor() {
    super("This Bot's running tasks could not be read in time.");
  }
}

interface BotTask {
  readonly projectId: string;
  readonly taskId: string;
  readonly createdAt: string;
}

const admissionTails = new Map<BotId, Promise<void>>();
/** Live reservations per Bot: token to expiry time, checked when read. */
const reservations = new Map<BotId, Map<symbol, number>>();

/**
 * CAN-10290: a start that may wait instead of being refused. When the Bot is
 * at its limit, or already has held starts (first come, first started), the
 * start runs without a slot and `held` turns true; the caller then holds its
 * first message with {@link holdBotSend}. Until then the task is a pending
 * hold: it counts as held, never in the start grace.
 */
export interface BotStartHold {
  readonly projectId: string;
  readonly taskId: string;
  held: boolean;
  /**
   * S2a R16: a worktree hold. When the held starts can't be read, the start
   * is counted as before holding existed instead of refused outright.
   */
  readonly countUnreadable?: true;
}

/**
 * Runs `start` when the Bot behind `creator` is under its limit, holding a
 * slot until `start` settles. A start with no creator (a person's own) or by
 * the Orchestrator runs at once, unlimited. With `hold`, a start at the
 * limit runs as a held start instead of being refused (CAN-10290).
 */
export async function admitBotStart<T>(
  creator: TaskCreator | undefined,
  start: () => Promise<T>,
  hold?: BotStartHold,
): Promise<T> {
  const botId = creator?.botId;
  if (botId === undefined || botId === APP_ADVISOR_BOT_ID) return start();
  const release = await withBotLock(botId, async () => {
    // R16: a store that can't be read counts the start as before holding
    // existed: admitted under the limit, refused (unreadable) at it.
    let unreadable: Error | undefined;
    if (hold)
      try {
        if ((await heldStartCount(botId)) > 0) return pendHold(hold, botId);
      } catch (error) {
        // A held cowork start (S1) is refused, before anything is created.
        if (!hold.countUnreadable) throw error;
        logMainProcessWarn('[bot-held-starts] Unreadable store:', error);
        unreadable =
          error instanceof Error
            ? error
            : new Error('The held starts could not be read.');
      }
    const limit = await botWorkLimit(botId);
    const reserved = liveReservations(botId);
    const active =
      reserved >= limit
        ? reserved
        : reserved + (await activeBotTaskCount(botId, limit - reserved));
    if (active < limit) return reserve(botId);
    if (unreadable !== undefined) throw unreadable;
    if (hold) return pendHold(hold, botId);
    throw new BotWorkLimitError(limit);
  });
  try {
    return await start();
  } catch (error) {
    if (hold?.held) endPendingHold(hold);
    throw error;
  } finally {
    release();
  }
}

/**
 * CAN-10100: the Bot's Work at once, read from its settings file at every
 * admission (never cached). The settings read keeps only 1, 2 or 3; a read
 * that fails gives the default, so a Bot never gets more from a bad file.
 */
export async function botWorkLimit(botId: BotId): Promise<number> {
  try {
    return (await readBotSettings(botId)).workAtOnce;
  } catch {
    return BOT_WORK_AT_ONCE_DEFAULT;
  }
}

/** Check and reserve run one at a time per Bot; other Bots never wait. */
async function withBotLock<T>(
  botId: BotId,
  work: () => Promise<T>,
): Promise<T> {
  const previous = admissionTails.get(botId) ?? Promise.resolve();
  const run = previous.then(work);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  admissionTails.set(botId, tail);
  try {
    return await run;
  } finally {
    if (admissionTails.get(botId) === tail) admissionTails.delete(botId);
  }
}

function liveReservations(botId: BotId): number {
  const held = reservations.get(botId);
  if (!held) return 0;
  const now = Date.now();
  for (const [token, expiresAt] of held)
    if (expiresAt <= now) held.delete(token);
  if (held.size === 0) reservations.delete(botId);
  return held.size;
}

function reserve(botId: BotId): () => void {
  const token = Symbol('bot-start');
  const held = reservations.get(botId) ?? new Map<symbol, number>();
  held.set(token, Date.now() + BOT_RESERVATION_TTL_MS);
  reservations.set(botId, held);
  return (): void => {
    held.delete(token);
    if (held.size === 0 && reservations.get(botId) === held)
      reservations.delete(botId);
  };
}

/**
 * The Bot's active tasks, read from state (never a cached counter), stopping
 * at `cap`. A task is one the Bot created with a working chat, an active
 * workflow run, or a start still in its grace. Unreadable evidence counts only
 * within the grace: a heuristic, never a reason to block a Bot for good.
 */
export function activeBotTaskCount(botId: BotId, cap: number): Promise<number> {
  return withReadDeadline(countActiveBotTasks(botId, cap));
}

/**
 * CAN-10101: a read that hangs must not hold the Bot's lock. Past the
 * deadline the count rejects; the abandoned read only reads, and its late
 * result or failure is dropped.
 */
function withReadDeadline<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new BotAdmissionReadTimeoutError()),
      BOT_ADMISSION_READ_DEADLINE_MS,
    );
    timer.unref?.();
  });
  read.catch(() => undefined);
  return Promise.race([read, deadline]).finally(() => clearTimeout(timer));
}

async function countActiveBotTasks(botId: BotId, cap: number): Promise<number> {
  const now = Date.now();
  const runs = activeRunTasks();
  const held = await heldTaskKeys();
  // CAN-10390 R6: a task a clean quit interrupted keeps its slot while its
  // one Continue is undecided or in flight.
  for (const task of await readRestartPendingTasks())
    runs.add(runKey(task.projectId, task.worktreeId));
  let count = 0;
  for (const item of (await readProjectInventory()).items) {
    for (const task of await botTasksIn(item, botId)) {
      if (!(await isActive(task, runs, held, now))) continue;
      count += 1;
      if (count >= cap) return count;
    }
  }
  return count;
}

async function botTasksIn(item: SidebarItem, botId: BotId): Promise<BotTask[]> {
  const createdByBot = (value: unknown): boolean =>
    readTaskCreator(value)?.botId === botId;
  try {
    if (item.type === 'cowork') {
      const { entries } = await readProjectEntries(item.id);
      return entries
        .filter(
          (entry) =>
            entry.id !== COWORK_HOME_WORKTREE_ID &&
            createdByBot(entry.createdBy),
        )
        .map((entry) => ({
          projectId: item.id,
          taskId: entry.id,
          createdAt: entry.createdAt,
        }));
    }
    const worktrees = await readProjectWorktrees(item.id);
    return worktrees
      .filter(
        (worktree) =>
          worktree.uuid !== COWORK_HOME_WORKTREE_ID &&
          createdByBot(worktree.createdBy),
      )
      .map((worktree) => ({
        projectId: item.id,
        taskId: worktree.uuid,
        createdAt: worktree.createdAt,
      }));
  } catch {
    // One unreadable project must not stop every Bot start.
    return [];
  }
}

/**
 * CAN-10390 R6: the tasks whose restart Continue keeps their slot, as main's
 * restart pass (`bot-run-usage-resume.ts`) reports them once main's startup
 * registers it, before the held-start pump starts; none before. Registered
 * rather than imported, so the count never loads the restart pass's graph.
 */
let readRestartPendingTasks = (): Promise<
  readonly { projectId: string; worktreeId: string }[]
> => Promise.resolve([]);

export function setRestartPendingTasks(
  read: typeof readRestartPendingTasks,
): void {
  readRestartPendingTasks = read;
}

/**
 * CAN-10390 R1, the one place that says whose a chat a clean quit stopped
 * is: its Bot project's id when it is a Bot project's own chat, or a chat in
 * a task (work entry or worktree) whose stored creator is a Bot. Null when
 * the task's row was read and has no Bot creator, or is gone (a cowork home
 * chat is no task). Throws when the project or its tasks can't be read, so
 * the caller decides nothing.
 */
export async function restartChatBotProjectId(target: {
  readonly projectId: string;
  readonly worktreeId: string;
}): Promise<string | null> {
  if (isBotProjectId(target.projectId)) return target.projectId;
  if (target.worktreeId === COWORK_HOME_WORKTREE_ID) return null;
  const projectId = resolveCoworkWorkspaceId(target.projectId);
  const item = (await readProjectInventory()).items.find(
    (candidate) => resolveCoworkWorkspaceId(candidate.id) === projectId,
  );
  // A project the inventory doesn't list is not decided: it may be a read
  // that missed it.
  if (!item) throw new Error('The task’s project could not be read.');
  const rows =
    item.type === 'cowork'
      ? (await readProjectEntries(item.id)).entries.map((entry) => ({
          id: entry.id,
          createdBy: entry.createdBy,
        }))
      : (await readProjectWorktrees(item.id)).map((worktree) => ({
          id: worktree.uuid,
          createdBy: worktree.createdBy,
        }));
  const botId = readTaskCreator(
    rows.find((row) => row.id === target.worktreeId)?.createdBy,
  )?.botId;
  return botId === undefined ? null : projectIdForBotId(botId);
}

async function isActive(
  task: BotTask,
  runs: ReadonlySet<string>,
  held: ReadonlySet<string>,
  now: number,
): Promise<boolean> {
  const key = runKey(task.projectId, task.taskId);
  if (runs.has(key)) return true;
  let settled = false;
  try {
    // CAN-10110: read through the route that serves chat state.
    for (const state of await readTaskChatActivity(
      task.projectId,
      task.taskId,
    )) {
      if (state === 'active') return true;
      if (state === 'settled') settled = true;
    }
  } catch {
    // Unreadable chat state: only the start grace can count it.
  }
  // CAN-10290: a held task's never-run chat is not a start in grace, nor is
  // one whose held message was dropped unsent; once its held message is
  // sent, or may have been, its grace runs from that send.
  if ((held.has(key) || droppedHeld.has(key)) && !sentAt.has(key)) return false;
  const age = now - Math.max(Date.parse(task.createdAt), sentAt.get(key) ?? 0);
  return !settled && age >= 0 && age < BOT_START_GRACE_MS;
}

function activeRunTasks(): Set<string> {
  const keys = new Set<string>();
  for (const handle of getActivePipelineExecutionHandles()) {
    const state = handle.getState();
    if (
      (state.status === 'pending' ||
        state.status === 'running' ||
        state.status === 'paused') &&
      state.project_id !== undefined &&
      state.worktree_id !== undefined
    )
      keys.add(runKey(state.project_id, state.worktree_id));
  }
  return keys;
}

function runKey(projectId: string, taskId: string): string {
  return JSON.stringify([resolveCoworkWorkspaceId(projectId), taskId]);
}

// CAN-10290: held starts. Design and race table: the CAN-10290 PR description.

/** How often held starts are tried while any wait. */
export const HELD_START_RETRY_MS = 15_000;

/** Pending holds: task key to expiry, until the held message is on disk. */
const pendingHolds = new Map<
  string,
  { botId: BotId; heldAt: number; expiresAt: number }
>();
/**
 * When a held task's message was sent, or a send whose outcome is unknown
 * was tried, by task key. An unknown one is cleared by the readback that
 * finds it was not accepted.
 */
const sentAt = new Map<string, number>();
/** Tasks whose held message was dropped, by task key. */
const droppedHeld = new Set<string>();
/** Hold times only increase, so a pending hold's place is never a tie. */
let lastHeldAt = 0;

function pendHold(hold: BotStartHold, botId: BotId): () => void {
  hold.held = true;
  const now = Date.now();
  lastHeldAt = Math.max(now, lastHeldAt + 1);
  pendingHolds.set(runKey(hold.projectId, hold.taskId), {
    botId,
    heldAt: lastHeldAt,
    expiresAt: now + BOT_RESERVATION_TTL_MS,
  });
  return () => undefined;
}

/** A held start that will not reach {@link holdBotSend} stops pending. */
export function endPendingHold(hold: BotStartHold): void {
  pendingHolds.delete(runKey(hold.projectId, hold.taskId));
}

function livePendingHolds(): Map<string, { botId: BotId; heldAt: number }> {
  const now = Date.now();
  const live = new Map<string, { botId: BotId; heldAt: number }>();
  for (const [key, pending] of pendingHolds)
    if (pending.expiresAt <= now) pendingHolds.delete(key);
    else live.set(key, pending);
  return live;
}

/** Rejects when the store can't be read: the start is then refused. */
async function heldStartCount(botId: BotId): Promise<number> {
  let count = 0;
  for (const pending of livePendingHolds().values())
    if (pending.botId === botId) count += 1;
  for (const row of await listHeldStarts()) if (row.botId === botId) count += 1;
  return count;
}

/**
 * The held tasks, pending or on disk. With `strict` an unreadable store
 * rejects; otherwise only pending holds are known, which counts more tasks
 * in their grace, never fewer.
 */
async function heldTaskKeys(strict = false): Promise<Set<string>> {
  const keys = new Set(livePendingHolds().keys());
  let saved: readonly HeldRow[] = [];
  try {
    saved = await listHeldStarts();
  } catch (error) {
    if (strict) throw error;
    logMainProcessWarn('[bot-held-starts] Unreadable store:', error);
  }
  for (const row of saved) keys.add(runKey(row.projectId, row.taskId));
  return keys;
}

/** Whether a chat of a task has messages: someone or something started it. */
const chatStarted = (tab: {
  readonly transcript?: { readonly messageCount?: number } | undefined;
  readonly messages: readonly unknown[];
}): boolean => (tab.transcript?.messageCount ?? tab.messages.length) > 0;

/** A task main still holds until its Bot has a free slot (CAN-10290 S3). */
export interface WaitingHeldTask {
  readonly botId: BotId;
  readonly projectId: string;
  readonly taskId: string;
  /** The Bot's Work at once, as admission reads it now. */
  readonly workAtOnce: number;
  /** The held first message, once there is one (CAN-10389). */
  readonly firstMessage?: string;
}

/**
 * S3 (U1): the held tasks that still wait, for the UI's Waiting line and
 * status. Leaves out a task whose held send went out or may have (outcome
 * unknown), one whose row was dropped, and one with a chat that has
 * messages: someone started it, or a send landed, also before a restart. A
 * task whose chats can't be read is left out, so the UI shows nothing rather
 * than something wrong. Rejects when the store can't be read.
 */
export async function listWaitingHeldTasks(): Promise<WaitingHeldTask[]> {
  const rows = await listHeldStarts();
  const { readChatTabsFile } = await import('../lib/chat-tabs-reader');
  const limits = new Map<BotId, Promise<number>>();
  const waiting = await Promise.all(
    rows.map(async (row): Promise<WaitingHeldTask | undefined> => {
      const key = runKey(row.projectId, row.taskId);
      if (sentAt.has(key) || droppedHeld.has(key)) return undefined;
      try {
        const { tabs } = await readChatTabsFile(row.projectId, row.taskId);
        if (tabs.some(chatStarted)) return undefined;
      } catch {
        return undefined;
      }
      let limit = limits.get(row.botId);
      if (limit === undefined) {
        limit = botWorkLimit(row.botId);
        limits.set(row.botId, limit);
      }
      return {
        botId: row.botId,
        projectId: row.projectId,
        taskId: row.taskId,
        workAtOnce: await limit,
        ...(hasHeldMessage(row) ? { firstMessage: row.text } : {}),
      };
    }),
  );
  return waiting.filter((task) => task !== undefined);
}

/** Message for a Bot's send into its own task while that task is held. */
export const BOT_HELD_TASK_SEND_MESSAGE =
  "This task is waiting for a free slot. Its first message starts by itself when one of this Bot's tasks finishes; send more after that.";

/**
 * R11: a Bot may not start a held task by sending into it, which would pass
 * its limit. Rejects when the held starts can't be read. Only the held send
 * itself (`startHeld`) starts it.
 */
export async function isHeldBotTask(
  projectId: string,
  taskId: string,
): Promise<boolean> {
  return (await heldTaskKeys(true)).has(runKey(projectId, taskId));
}

/** R11s: a Bot's scheduled message into its own task while that task is held. */
export const BOT_HELD_TASK_SCHEDULE_MESSAGE =
  'This task is waiting for a free slot. Schedule messages into it after its first message starts.';

/** What a held creation's receipt says instead of an accepted input. */
export const BOT_HELD_START_MESSAGE =
  "This Bot is running as many tasks as it can at once. The task is created and its first message starts by itself when one of this Bot's tasks finishes.";

/**
 * Holds a held start's first message: durable before this resolves, then
 * tried in order. `botModeOrigins` are the sending turn's, captured now.
 */
export async function holdBotSend(
  hold: BotStartHold,
  send: Omit<
    HeldBotStart,
    'v' | 'seq' | 'heldAt' | 'botId' | 'commandId' | 'userMessageId'
  >,
): Promise<void> {
  const pending = pendingHolds.get(runKey(hold.projectId, hold.taskId));
  try {
    if (!pending) throw new Error('The held start is no longer pending.');
    await addHeldStart({
      ...send,
      botId: pending.botId,
      heldAt: pending.heldAt,
      commandId: randomUUID(),
      userMessageId: randomUUID(),
    });
  } finally {
    endPendingHold(hold);
  }
  void kickBotHeldStarts();
}

/**
 * S2a R12: a holdable worktree create's hold. Its task id is the claimed id
 * when the caller gave one, else a token until the worktree exists.
 */
export function worktreeStartHold(
  projectId: string,
  claimedTaskId: string | undefined,
): BotStartHold {
  return {
    projectId,
    taskId: claimedTaskId ?? `pending-hold:${randomUUID()}`,
    held: false,
    countUnreadable: true,
  };
}

/**
 * S2a R12: writes a held worktree's row, with no message yet, once the
 * worktree exists. Never throws (R16): when the row can't be written the
 * task runs unheld, counted only in its start grace, and that is logged.
 */
export async function holdBotTask(
  hold: BotStartHold,
  taskId: string,
): Promise<void> {
  const pending = pendingHolds.get(runKey(hold.projectId, hold.taskId));
  try {
    if (!pending) throw new Error('The held start is no longer pending.');
    await addHeldStart({
      botId: pending.botId,
      heldAt: pending.heldAt,
      projectId: hold.projectId,
      taskId,
    });
  } catch (error) {
    logMainProcessWarn(
      "[bot-held-starts] A held worktree's row couldn't be written; it runs unheld:",
      error,
    );
  } finally {
    endPendingHold(hold);
  }
  void kickBotHeldStarts();
}

/** R13: the refusal for a send that can't be a held task's first message. */
export const BOT_HELD_TASK_BRIEF_MESSAGE =
  'This task is waiting for a free slot. Send its brief without watchers; it starts by itself.';

/** S2a: a Bot's fix chat in its own held task is refused (R11). */
export const BOT_HELD_TASK_FIX_CHAT_MESSAGE =
  'This task is waiting for a free slot. Start this chat after the task starts.';

/** What a Bot's held brief's receipt says instead of an accepted input. */
export const BOT_HELD_BRIEF_MESSAGE =
  "This Bot is running as many tasks as it can at once. The message is held and starts by itself when one of this Bot's tasks finishes.";

/**
 * R13: a Bot's send into one of its held tasks. `held` when it became the
 * task's first message; `send` when the task is no longer held (released),
 * so the send goes on as usual. Any other case is refused with R11's text.
 * `message` is undefined when the send can't be a first message (watchers,
 * another caller, a chat that isn't empty). `tabsAt` (S2b) is the revision
 * a window's new chat committed at, read at or past it so a daemon commit
 * main's resident copy hasn't seen yet still counts.
 */
export async function holdBotTaskMessage(
  projectId: string,
  taskId: string,
  message: (() => Promise<HeldMessage | undefined>) | undefined,
  tabsAt?: number,
): Promise<'held' | 'send' | { refused: string }> {
  const key = runKey(projectId, taskId);
  const isTask = (row: HeldRow): boolean =>
    runKey(row.projectId, row.taskId) === key;
  const keys = await heldTaskKeys(true);
  if (!keys.has(key)) return 'send';
  const row = (await listHeldStarts()).find(isTask);
  // Pending: its create hasn't returned yet.
  if (!row) return { refused: BOT_HELD_TASK_BRIEF_MESSAGE };
  if (hasHeldMessage(row)) return { refused: BOT_HELD_TASK_SEND_MESSAGE };
  const brief = message && (await message());
  if (!brief || botIdForProjectId(brief.source.projectId) !== row.botId)
    return { refused: BOT_HELD_TASK_BRIEF_MESSAGE };
  // Only a chat of a task no one has started can take its first message.
  const { readChatTabsFile, readChatTabsFileAt } =
    await import('../lib/chat-tabs-reader');
  const tabs = (
    tabsAt === undefined
      ? await readChatTabsFile(projectId, taskId)
      : await readChatTabsFileAt(projectId, taskId, tabsAt)
  ).tabs;
  if (
    !tabs.some((tab) => tab.id === brief.chatId) ||
    tabs.some(
      (tab) => (tab.transcript?.messageCount ?? tab.messages.length) > 0,
    )
  )
    return { refused: BOT_HELD_TASK_BRIEF_MESSAGE };
  let result: Awaited<ReturnType<typeof completeHeldTask>>;
  try {
    result = await completeHeldTask(isTask, brief);
  } catch (error) {
    logMainProcessWarn(
      "[bot-held-starts] A held brief couldn't be written:",
      error,
    );
    return { refused: "The message couldn't be held. Try again shortly." };
  }
  if (result === 'has_message') return { refused: BOT_HELD_TASK_SEND_MESSAGE };
  if (result === 'absent') return 'send';
  void kickBotHeldStarts();
  return 'held';
}

/**
 * S2b R18: whether a worktree a Bot's relay just created waits for a slot
 * with no first message yet, read now. An unreadable store says no, so the
 * window sends the prompt itself as before.
 */
export async function botHoldOf(
  projectId: string,
  taskId: string,
): Promise<boolean> {
  const key = runKey(projectId, taskId);
  return listHeldStarts().then(
    (rows) =>
      rows.some(
        (row) =>
          runKey(row.projectId, row.taskId) === key && !hasHeldMessage(row),
      ),
    () => false,
  );
}

let pump: Promise<void> | undefined;
let pumpAgain = false;
let pumpTimer: ReturnType<typeof setTimeout> | undefined;
let pumpStopped = true;

/** Starts trying held starts, now and whenever one waits. */
export function startBotHeldStarts(): () => void {
  pumpStopped = false;
  void kickBotHeldStarts();
  return () => {
    pumpStopped = true;
    clearTimeout(pumpTimer);
  };
}

/**
 * One pass at a time; a kick during a pass runs one more after it. Resolves
 * when no pass is left to run.
 */
export function kickBotHeldStarts(): Promise<void> {
  if (pumpStopped) return Promise.resolve();
  if (pump) {
    pumpAgain = true;
    return pump;
  }
  clearTimeout(pumpTimer);
  const pass = startHeldStarts()
    .catch((error: unknown) =>
      logMainProcessWarn('[bot-held-starts] Pass failed:', error),
    )
    .then(async (): Promise<void> => {
      pump = undefined;
      if (pumpAgain) {
        pumpAgain = false;
        return kickBotHeldStarts();
      }
      if (pumpStopped) return;
      // An unreadable store may still hold rows: keep retrying, never reject.
      const waiting = await listHeldStarts().then(
        (rows) => rows.length > 0,
        (error: unknown) => {
          logMainProcessWarn('[bot-held-starts] Unreadable store:', error);
          return true;
        },
      );
      if (waiting && !pumpStopped) {
        clearTimeout(pumpTimer);
        pumpTimer = setTimeout(
          () => void kickBotHeldStarts(),
          HELD_START_RETRY_MS,
        );
        pumpTimer.unref?.();
      }
    });
  pump = pass;
  return pass;
}

/**
 * Each Bot's held starts, tried oldest first; Bots never wait on each other.
 * Only the Bot's slot state stops its queue (R2): at its limit, its count
 * unreadable, or behind an earlier hold still being written. A row kept for
 * its own reason is tried again next pass and never holds the rows behind it.
 */
async function startHeldStarts(): Promise<void> {
  const rows = await listHeldStarts();
  const bots = [...new Set(rows.map((row) => row.botId))].sort();
  // After a registry read fails or times out, this pass reads it no more:
  // the next Bots' reads would queue behind the stuck one.
  let registryReadable = true;
  for (const botId of bots) {
    const own = rows.filter((held) => held.botId === botId);
    // R15: a deleted or archived Bot's rows go. A failed drop waits for the
    // next pass and never stops the Bots after it (R10).
    const standing = registryReadable ? await heldBotRetired(botId) : 'unread';
    if (standing === 'unread') registryReadable = false;
    else if (standing.retired !== undefined) {
      const reason = standing.retired;
      try {
        for (const row of own) await dropHeld(row, reason);
      } catch (error) {
        logMainProcessWarn('[bot-held-starts] Could not drop a start:', error);
      }
      continue;
    }
    for (const row of own) {
      if (heldEarlier(botId, row.heldAt)) break;
      const outcome = hasHeldMessage(row)
        ? await startHeld(row)
        : await releaseHeld(row);
      if (outcome === 'at_limit') break;
    }
  }
}

/**
 * R15: why a Bot's held rows can never start (`retired`), if they can't.
 * Only the Bot's own record read from the registry decides: a tombstone or a
 * finished archive. An unreadable or unsupported registry, a missing record
 * (a failed reload leaves only the default Bot; a purged Bot reads the
 * same) or an archive still in progress keeps the rows. `unread`: the read
 * failed or passed its deadline, which keeps them too.
 */
async function heldBotRetired(
  botId: BotId,
): Promise<{ retired?: string } | 'unread'> {
  try {
    const {
      botArchiveLifecycle,
      getBotRegistryStore,
      readBotRegistryLoadState,
    } = await import('./store-runtime');
    const { status, record } = await withReadDeadline(
      readBotRegistryLoadState(getBotRegistryStore(), botId, {
        readOnly: true,
      }),
    );
    if ((status !== 'loaded' && status !== 'healthy-absent') || !record)
      return {};
    if (record.deletedAt !== null) return { retired: 'its Bot was deleted' };
    if (botArchiveLifecycle(record) === 'archived')
      return { retired: 'its Bot was archived' };
    return {};
  } catch (error) {
    logMainProcessWarn(
      "[bot-held-starts] Could not read a held start's Bot:",
      error,
    );
    return 'unread';
  }
}

/** Whether a hold of this Bot decided before `heldAt` is still pending. */
function heldEarlier(botId: BotId, heldAt: number): boolean {
  for (const pending of livePendingHolds().values())
    if (pending.botId === botId && pending.heldAt < heldAt) return true;
  return false;
}

/**
 * Starts one held message when its Bot is under its limit, or drops it when
 * it can never start (R9). A failed send keeps it only when
 * {@link heldSendFailure} calls the failure transient (R1).
 */
async function startHeld(
  row: HeldBotStart,
): Promise<'started' | 'dropped' | 'kept' | 'at_limit'> {
  const release = await reserveFreeSlot(row.botId);
  if (!release) return 'at_limit';
  try {
    // Read after the slot is reserved, right before the send (R8, R9).
    let reason: string | undefined;
    try {
      reason = await heldStartGone(row);
    } catch (error) {
      logMainProcessWarn('[bot-held-starts] Could not check a start:', error);
      return 'kept';
    }
    if (reason !== undefined) return await dropHeld(row, reason);
    // R7: the modes are read now. Read-only, or a mode that can't be read,
    // keeps the row until the Bot may start work again.
    const { botModeBlocksHeldSend } =
      await import('../app-advisor/bot-mode-gate');
    if (await botModeBlocksHeldSend(row.botId, row.botModeOrigins)) {
      logMainProcessWarn(
        "[bot-held-starts] A held start waits: its Bot's mode doesn't let it start work now.",
      );
      return 'kept';
    }
    const { dispatchAgentChatSend } =
      await import('../agent-messaging/send-orchestration');
    const { storedWorkBotModeOrigins } =
      await import('../agent-messaging/sender-context');
    const commit = heldSendCommitCheck(row.userMessageId);
    try {
      await dispatchAgentChatSend(
        {
          type: 'projects.send_message',
          projectId: row.projectId,
          taskId: row.taskId,
          chatId: row.chatId,
          text: row.text,
          ...(row.queueForSetup ? { queueForSetup: true } : {}),
        },
        {
          caller: { kind: 'app_advisor', source: row.source },
          fixedIds: {
            commandId: row.commandId,
            userMessageId: row.userMessageId,
          },
          heldBotModeOrigins: storedWorkBotModeOrigins(row.botModeOrigins),
          heldStartCommit: commit.check,
        },
      );
    } catch (error) {
      // R8 at the commit: a person's message got there first.
      const failure: HeldSendFailure = commit.refused()
        ? { kind: 'drop', reason: 'its chat was started by someone else' }
        : await heldSendFailure(error);
      if (failure.kind === 'drop') return await dropHeld(row, failure.reason);
      // It may have landed: its slot counts until a readback says no (R2).
      if (failure.kind === 'unknown') {
        sentAt.set(runKey(row.projectId, row.taskId), Date.now());
        // S3: it no longer reads as waiting while its outcome is unknown.
        notifyHeldStartsChanged();
      }
      logMainProcessWarn('[bot-held-starts] A held start waits:', error);
      return 'kept';
    }
    sentAt.set(runKey(row.projectId, row.taskId), Date.now());
    // S3: sent, even if the row's removal below fails.
    notifyHeldStartsChanged();
    await removeHeldStart((held) => isSameTask(held, row));
    return 'started';
  } catch (error) {
    // The store's reads and writes, or stored modes that can't be read.
    logMainProcessWarn('[bot-held-starts] A held start did not start:', error);
    return 'kept';
  } finally {
    release();
  }
}

/** A slot for a held row when the Bot is under its limit, else undefined. */
async function reserveFreeSlot(
  botId: BotId,
): Promise<(() => void) | undefined> {
  try {
    return await withBotLock(botId, async () => {
      const limit = await botWorkLimit(botId);
      const reserved = liveReservations(botId);
      const active =
        reserved >= limit
          ? reserved
          : reserved + (await activeBotTaskCount(botId, limit - reserved));
      return active < limit ? reserve(botId) : undefined;
    });
  } catch (error) {
    logMainProcessWarn('[bot-held-starts] Could not count tasks:', error);
    return undefined;
  }
}

/**
 * R14: a held task with no message yet, at a free slot, is released: its
 * row goes (only while it still has no message) and its start grace runs
 * from now, so the Bot's brief, when it comes, is sent at once. A row that
 * got its message meanwhile is sent by the next pass.
 */
async function releaseHeld(
  row: HeldRow,
): Promise<'started' | 'dropped' | 'kept' | 'at_limit'> {
  const release = await reserveFreeSlot(row.botId);
  if (!release) return 'at_limit';
  const key = runKey(row.projectId, row.taskId);
  try {
    let reason: string | undefined;
    try {
      reason = await heldStartGone(row);
    } catch (error) {
      logMainProcessWarn('[bot-held-starts] Could not check a start:', error);
      return 'kept';
    }
    if (reason !== undefined) return await dropHeld(row, reason);
    sentAt.set(key, Date.now());
    if (await releaseHeldTask((held) => isSameTask(held, row)))
      return 'started';
    sentAt.delete(key);
    void kickBotHeldStarts();
    return 'kept';
  } catch (error) {
    sentAt.delete(key);
    logMainProcessWarn(
      '[bot-held-starts] A held task was not released:',
      error,
    );
    return 'kept';
  } finally {
    release();
  }
}

const isSameTask = (a: HeldRow, b: HeldRow): boolean =>
  runKey(a.projectId, a.taskId) === runKey(b.projectId, b.taskId);

async function dropHeld(row: HeldRow, reason: string): Promise<'dropped'> {
  logMainProcessWarn(`[bot-held-starts] Dropped a held start: ${reason}.`);
  droppedHeld.add(runKey(row.projectId, row.taskId));
  // S3: dropped, even if the row's removal below fails.
  notifyHeldStartsChanged();
  await removeHeldStart((held) => isSameTask(held, row));
  return 'dropped';
}

/**
 * Send refusals that may clear by themselves: the chat isn't ready for input
 * yet (its port, a usage lock), a quota, context that hasn't settled, or a
 * setting or folder the person can restore.
 */
const TRANSIENT_HELD_SEND_REFUSALS: ReadonlySet<string> = new Set([
  'target_not_ready',
  'quota_exceeded',
  'owner_context_unavailable',
  'agent_origin_unavailable',
  'advisor_access_disabled',
  'cowork_folder_missing',
]);

type HeldSendFailure =
  | { kind: 'drop'; reason: string }
  | { kind: 'refused_for_now' }
  | { kind: 'unknown' };

/**
 * R1, the one place a failed held send is judged. Every typed refusal is
 * terminal (the source chat or task is gone, the Bot is unknown, the send is
 * invalid or not allowed) unless it is listed as transient or is a read that
 * failed. An untyped error is an I/O failure or an outcome that couldn't be
 * confirmed: it is tried again, and the fixed ids keep a send that did land
 * from repeating (R6).
 */
async function heldSendFailure(error: unknown): Promise<HeldSendFailure> {
  const { isAgentChatSendError } =
    await import('../agent-messaging/send-orchestration');
  if (!isAgentChatSendError(error)) return { kind: 'unknown' };
  if (TRANSIENT_HELD_SEND_REFUSALS.has(error.code))
    return { kind: 'refused_for_now' };
  // Discovery reports a chat state or inventory it couldn't read as
  // `not_found`; its cause tells the two apart.
  const cause: unknown = 'cause' in error ? error.cause : undefined;
  if (
    typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    cause.code === 'execution_failed'
  )
    return { kind: 'refused_for_now' };
  return { kind: 'drop', reason: `its send was refused (${error.code})` };
}

/** Why a held message is refused at its commit (R8). */
const HELD_CHAT_STARTED_REFUSAL =
  'This chat was started before its held first message was sent.';

/**
 * R8, checked as the held message commits and again as its turn starts: the
 * chat holds no message but this one. A chat with queued input already holds
 * the message that started its turn. A tab whose messages can't be read
 * refuses; the row is then kept.
 */
function heldSendCommitCheck(userMessageId: string): {
  check: (tab: object) => string | undefined;
  refused: () => boolean;
} {
  let refused = false;
  return {
    check: (tab) => {
      const messages: unknown = 'messages' in tab ? tab.messages : undefined;
      if (!Array.isArray(messages)) return HELD_CHAT_STARTED_REFUSAL;
      const other = messages.some(
        (message: unknown) =>
          !(
            typeof message === 'object' &&
            message !== null &&
            'id' in message &&
            message.id === userMessageId
          ),
      );
      if (!other) return undefined;
      refused = true;
      return HELD_CHAT_STARTED_REFUSAL;
    },
    refused: () => refused,
  };
}

/**
 * Why a held row can never start, read now (R8, R9, R9′), or undefined.
 * Throws when the state can't be read, which keeps the row.
 */
async function heldStartGone(row: HeldRow): Promise<string | undefined> {
  if (
    hasHeldMessage(row) &&
    botIdForProjectId(row.source.projectId) !== row.botId
  )
    return 'its sender is not this Bot';
  // R9′: a cowork entry, or a code worktree in a code project.
  const projectId = resolveCoworkWorkspaceId(row.projectId);
  const item = (await readProjectInventory()).items.find(
    (candidate) => resolveCoworkWorkspaceId(candidate.id) === projectId,
  );
  // An unlisted project may be a read in flux: the row is kept (it expires).
  if (!item) throw new Error("The held task's project is not listed.");
  const createdBy =
    item.type === 'cowork'
      ? (await readProjectEntries(row.projectId)).entries.find(
          (entry) => entry.id === row.taskId,
        )?.createdBy
      : (await readProjectWorktrees(row.projectId)).find(
          (worktree) => worktree.uuid === row.taskId,
        )?.createdBy;
  if (createdBy === undefined) return 'its task was deleted';
  if (readTaskCreator(createdBy)?.botId !== row.botId)
    return "its task is not this Bot's";
  const { readChatTabsFile } = await import('../lib/chat-tabs-reader');
  const tabs = (await readChatTabsFile(row.projectId, row.taskId)).tabs;
  // No message yet: a chat with messages means someone started the task.
  if (!hasHeldMessage(row))
    return tabs.some(chatStarted)
      ? 'its task was started by someone else'
      : undefined;
  const target = {
    projectId: row.projectId,
    worktreeId: row.taskId,
    chatId: row.chatId,
  };
  const { agentSendHeld } =
    await import('../agent-messaging/send-orchestration');
  if (await agentSendHeld(target, row)) {
    // Accepted, its reply lost: its grace runs from now (R3).
    sentAt.set(runKey(row.projectId, row.taskId), Date.now());
    return 'it was already sent';
  }
  // Not accepted: an earlier unknown outcome no longer holds a slot, and
  // the task reads as waiting again (S3).
  if (sentAt.delete(runKey(row.projectId, row.taskId)))
    notifyHeldStartsChanged();
  const tab = (await readChatTabsFile(row.projectId, row.taskId)).tabs.find(
    (candidate) => candidate.id === row.chatId,
  );
  if (!tab) return 'its chat was closed';
  if (chatStarted(tab)) return 'its chat was started by someone else';
  return undefined;
}
