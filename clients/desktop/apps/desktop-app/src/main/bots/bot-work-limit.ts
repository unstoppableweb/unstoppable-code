import type { BotId } from '@canopy/protocol/chat-targets';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  isBotProjectId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { randomUUID } from 'node:crypto';
import { BOT_WORK_AT_ONCE_DEFAULT } from '@canopy/protocol/canopy-core';
import {
  listProjectTasks,
  type ProjectTask,
} from '@canopy/desktop-shared/lib/project-tasks';
import { readTaskCreator } from '@canopy/desktop-shared/lib/task-creator';
import {
  COWORK_HOME_WORKTREE_ID,
  type SidebarItem,
  type TaskCreator,
} from '@canopy/desktop-shared/types';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readBotSettings } from './bot-settings';
import { getActivePipelineExecutionHandles } from '../pipelines/pipeline-execution-registry';
import { readTaskChatActivity } from '../project-discovery/runtime-state';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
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
import { readProjectInventory } from '../project-discovery/sources';
import { discoveryTaskReader } from '../project-discovery/task-reader';

export const BOT_START_GRACE_MS = 2 * 60_000;
export const BOT_RESERVATION_TTL_MS = 10 * 60_000;
export const BOT_ADMISSION_READ_DEADLINE_MS = 30_000;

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
const reservations = new Map<BotId, Map<symbol, number>>();

export interface BotStartHold {
  readonly projectId: string;
  readonly taskId: string;
  held: boolean;
  readonly countUnreadable?: true;
}

export async function admitBotStart<T>(
  creator: TaskCreator | undefined,
  start: () => Promise<T>,
  hold?: BotStartHold,
): Promise<T> {
  const botId = creator?.botId;
  if (botId === undefined || botId === APP_ADVISOR_BOT_ID) return start();
  const release = await withBotLock(botId, async () => {
    let unreadable: Error | undefined;
    if (hold)
      try {
        if ((await heldStartCount(botId)) > 0) return pendHold(hold, botId);
      } catch (error) {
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

export async function botWorkLimit(botId: BotId): Promise<number> {
  try {
    return (await readBotSettings(botId)).workAtOnce;
  } catch {
    return BOT_WORK_AT_ONCE_DEFAULT;
  }
}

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

export function activeBotTaskCount(botId: BotId, cap: number): Promise<number> {
  return withReadDeadline(countActiveBotTasks(botId, cap));
}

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
  try {
    return (await listRegisteredTasks(item.id, item.type))
      .filter(
        ({ id, record }) =>
          id !== COWORK_HOME_WORKTREE_ID &&
          readTaskCreator(record.createdBy)?.botId === botId,
      )
      .map(({ id, createdAt }) => ({
        projectId: item.id,
        taskId: id,
        createdAt,
      }));
  } catch {
    return [];
  }
}

function listRegisteredTasks(
  projectId: string,
  type: SidebarItem['type'],
): Promise<ProjectTask[]> {
  return listProjectTasks({ projectId, type }, discoveryTaskReader);
}

let readRestartPendingTasks = (): Promise<
  readonly { projectId: string; worktreeId: string }[]
> => Promise.resolve([]);

export function setRestartPendingTasks(
  read: typeof readRestartPendingTasks,
): void {
  readRestartPendingTasks = read;
}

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
  if (!item) throw new Error('The task’s project could not be read.');
  const tasks = await listRegisteredTasks(item.id, item.type);
  const botId = readTaskCreator(
    tasks.find(({ id }) => id === target.worktreeId)?.record.createdBy,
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
    for (const state of await readTaskChatActivity(
      task.projectId,
      task.taskId,
    )) {
      if (state === 'active') return true;
      if (state === 'settled') settled = true;
    }
  } catch {}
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

export const HELD_START_RETRY_MS = 15_000;

const pendingHolds = new Map<
  string,
  { botId: BotId; heldAt: number; expiresAt: number }
>();
const sentAt = new Map<string, number>();
const droppedHeld = new Set<string>();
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

async function heldStartCount(botId: BotId): Promise<number> {
  let count = 0;
  for (const pending of livePendingHolds().values())
    if (pending.botId === botId) count += 1;
  for (const row of await listHeldStarts()) if (row.botId === botId) count += 1;
  return count;
}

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

const chatStarted = (tab: {
  readonly transcript?: { readonly messageCount?: number } | undefined;
  readonly messages: readonly unknown[];
}): boolean => (tab.transcript?.messageCount ?? tab.messages.length) > 0;

interface HeldTaskChat {
  readonly id: string;
  readonly started: boolean;
}

async function readHeldTaskChats(
  projectId: string,
  taskId: string,
  tabsAt?: number,
): Promise<HeldTaskChat[]> {
  if (isChatStateConstructionAdmitted()) {
    const { readChatTabsFile, readChatTabsFileAt } =
      await import('../lib/chat-tabs-reader');
    const { tabs } =
      tabsAt === undefined
        ? await readChatTabsFile(projectId, taskId)
        : await readChatTabsFileAt(projectId, taskId, tabsAt);
    return tabs.map((tab) => ({ id: tab.id, started: chatStarted(tab) }));
  }
  const [{ readSessionChatScope }, { isChatCountedEmpty }] = await Promise.all([
    import('../services/session-chat-scope-reads'),
    import('../canopy-runtime/daemon-chat-tab-fields'),
  ]);
  const { tabsFile } = await readSessionChatScope(projectId, taskId);
  return tabsFile.tabs.map((tab) => {
    if (tab.kind === 'file' || isChatCountedEmpty(tab))
      return { id: tab.id, started: false };
    if (!tab.transcript?.committedMessageCount)
      throw new Error("A held task's chat has no message count.");
    return { id: tab.id, started: true };
  });
}

export interface WaitingHeldTask {
  readonly botId: BotId;
  readonly projectId: string;
  readonly taskId: string;
  readonly workAtOnce: number;
  readonly firstMessage?: string;
}

export async function listWaitingHeldTasks(): Promise<WaitingHeldTask[]> {
  const rows = await listHeldStarts();
  const limits = new Map<BotId, Promise<number>>();
  const waiting = await Promise.all(
    rows.map(async (row): Promise<WaitingHeldTask | undefined> => {
      const key = runKey(row.projectId, row.taskId);
      if (sentAt.has(key) || droppedHeld.has(key)) return undefined;
      try {
        const chats = await readHeldTaskChats(row.projectId, row.taskId);
        if (chats.some((chat) => chat.started)) return undefined;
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

export const BOT_HELD_TASK_SEND_MESSAGE =
  "This task is waiting for a free slot. Its first message starts by itself when one of this Bot's tasks finishes; send more after that.";

export async function isHeldBotTask(
  projectId: string,
  taskId: string,
): Promise<boolean> {
  return (await heldTaskKeys(true)).has(runKey(projectId, taskId));
}

export const BOT_HELD_TASK_SCHEDULE_MESSAGE =
  'This task is waiting for a free slot. Schedule messages into it after its first message starts.';

export const BOT_HELD_START_MESSAGE =
  "This Bot is running as many tasks as it can at once. The task is created and its first message starts by itself when one of this Bot's tasks finishes.";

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

export const BOT_HELD_TASK_BRIEF_MESSAGE =
  'This task is waiting for a free slot. Send its brief without watchers; it starts by itself.';

export const BOT_HELD_TASK_FIX_CHAT_MESSAGE =
  'This task is waiting for a free slot. Start this chat after the task starts.';

export const BOT_HELD_BRIEF_MESSAGE =
  "This Bot is running as many tasks as it can at once. The message is held and starts by itself when one of this Bot's tasks finishes.";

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
  if (!row) return { refused: BOT_HELD_TASK_BRIEF_MESSAGE };
  if (hasHeldMessage(row)) return { refused: BOT_HELD_TASK_SEND_MESSAGE };
  const brief = message && (await message());
  if (!brief || botIdForProjectId(brief.source.projectId) !== row.botId)
    return { refused: BOT_HELD_TASK_BRIEF_MESSAGE };
  const chats = await readHeldTaskChats(projectId, taskId, tabsAt);
  if (
    !chats.some((chat) => chat.id === brief.chatId) ||
    chats.some((chat) => chat.started)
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

export function startBotHeldStarts(): () => void {
  pumpStopped = false;
  void kickBotHeldStarts();
  return () => {
    pumpStopped = true;
    clearTimeout(pumpTimer);
  };
}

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

async function startHeldStarts(): Promise<void> {
  const rows = await listHeldStarts();
  const bots = [...new Set(rows.map((row) => row.botId))].sort();
  let registryReadable = true;
  for (const botId of bots) {
    const own = rows.filter((held) => held.botId === botId);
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

function heldEarlier(botId: BotId, heldAt: number): boolean {
  for (const pending of livePendingHolds().values())
    if (pending.botId === botId && pending.heldAt < heldAt) return true;
  return false;
}

async function startHeld(
  row: HeldBotStart,
): Promise<'started' | 'dropped' | 'kept' | 'at_limit'> {
  const release = await reserveFreeSlot(row.botId);
  if (!release) return 'at_limit';
  try {
    let reason: string | undefined;
    try {
      reason = await heldStartGone(row);
    } catch (error) {
      logMainProcessWarn('[bot-held-starts] Could not check a start:', error);
      return 'kept';
    }
    if (reason !== undefined) return await dropHeld(row, reason);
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
          ...(isChatStateConstructionAdmitted()
            ? {}
            : { beforeCommit: commit.beforeCommit }),
        },
      );
    } catch (error) {
      const failure: HeldSendFailure = commit.refused()
        ? { kind: 'drop', reason: 'its chat was started by someone else' }
        : await heldSendFailure(error, row);
      if (failure.kind === 'drop') return await dropHeld(row, failure.reason);
      if (failure.kind === 'unknown') {
        sentAt.set(runKey(row.projectId, row.taskId), Date.now());
        notifyHeldStartsChanged();
      }
      logMainProcessWarn('[bot-held-starts] A held start waits:', error);
      return 'kept';
    }
    sentAt.set(runKey(row.projectId, row.taskId), Date.now());
    notifyHeldStartsChanged();
    await removeHeldStart((held) => isSameTask(held, row));
    return 'started';
  } catch (error) {
    logMainProcessWarn('[bot-held-starts] A held start did not start:', error);
    return 'kept';
  } finally {
    release();
  }
}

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
  notifyHeldStartsChanged();
  await removeHeldStart((held) => isSameTask(held, row));
  return 'dropped';
}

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

async function heldSendFailure(
  error: unknown,
  row: HeldBotStart,
): Promise<HeldSendFailure> {
  const { agentSendHeld, isAgentChatSendError } =
    await import('../agent-messaging/send-orchestration');
  if (
    !isChatStateConstructionAdmitted() &&
    error instanceof CanopyOperationError &&
    error.payload.kind === 'capability_unavailable'
  ) {
    const target = {
      projectId: row.projectId,
      worktreeId: row.taskId,
      chatId: row.chatId,
    };
    const mayHold = await agentSendHeld(target, row).catch(() => true);
    return { kind: mayHold ? 'unknown' : 'refused_for_now' };
  }
  if (!isAgentChatSendError(error)) return { kind: 'unknown' };
  if (TRANSIENT_HELD_SEND_REFUSALS.has(error.code))
    return { kind: 'refused_for_now' };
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

function storedMessageCount(tab: object): number | undefined {
  const transcript: unknown = Reflect.get(tab, 'transcript');
  const count: unknown =
    typeof transcript === 'object' &&
    transcript !== null &&
    Reflect.get(transcript, 'committedMessageCount');
  return typeof count === 'number' ? count : undefined;
}

const HELD_CHAT_STARTED_REFUSAL =
  'This chat was started before its held first message was sent.';

function heldSendCommitCheck(userMessageId: string): {
  beforeCommit: () => void;
  check: (tab: object) => string | undefined;
  refused: () => boolean;
} {
  let refused = false;
  let committing = false;
  return {
    beforeCommit: () => {
      committing = true;
    },
    check: (tab) => {
      const beforeCommit = committing;
      committing = false;
      if (!isChatStateConstructionAdmitted()) {
        const stored = storedMessageCount(tab);
        if (stored === undefined && beforeCommit)
          return HELD_CHAT_STARTED_REFUSAL;
        if (stored !== undefined && stored > (beforeCommit ? 0 : 1)) {
          refused = true;
          return HELD_CHAT_STARTED_REFUSAL;
        }
      }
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

async function heldStartGone(row: HeldRow): Promise<string | undefined> {
  if (
    hasHeldMessage(row) &&
    botIdForProjectId(row.source.projectId) !== row.botId
  )
    return 'its sender is not this Bot';
  const projectId = resolveCoworkWorkspaceId(row.projectId);
  const item = (await readProjectInventory()).items.find(
    (candidate) => resolveCoworkWorkspaceId(candidate.id) === projectId,
  );
  if (!item) throw new Error("The held task's project is not listed.");
  const createdBy = (await listRegisteredTasks(row.projectId, item.type)).find(
    ({ id }) => id === row.taskId,
  )?.record.createdBy;
  if (createdBy === undefined) return 'its task was deleted';
  if (readTaskCreator(createdBy)?.botId !== row.botId)
    return "its task is not this Bot's";
  const chats = await readHeldTaskChats(row.projectId, row.taskId);
  if (!hasHeldMessage(row))
    return chats.some((chat) => chat.started)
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
    sentAt.set(runKey(row.projectId, row.taskId), Date.now());
    return 'it was already sent';
  }
  if (sentAt.delete(runKey(row.projectId, row.taskId)))
    notifyHeldStartsChanged();
  const chat = (await readHeldTaskChats(row.projectId, row.taskId)).find(
    (candidate) => candidate.id === row.chatId,
  );
  if (!chat) return 'its chat was closed';
  if (chat.started) return 'its chat was started by someone else';
  return undefined;
}
