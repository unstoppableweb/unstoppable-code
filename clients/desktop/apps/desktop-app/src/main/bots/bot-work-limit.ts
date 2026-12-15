import type { BotId } from '@canopy/protocol/chat-targets';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { BOT_WORK_AT_ONCE_DEFAULT } from '@canopy/protocol/canopy-core';
import { readTaskCreator } from '@canopy/desktop-shared/lib/task-creator';
import {
  COWORK_HOME_WORKTREE_ID,
  type SidebarItem,
  type TaskCreator,
} from '@canopy/desktop-shared/types';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { readBotSettings } from './bot-settings';
import { getActivePipelineExecutionHandles } from '../pipelines/pipeline-execution-registry';
import { readTaskChatActivity } from '../project-discovery/runtime-state';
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
 * Runs `start` when the Bot behind `creator` is under its limit, holding a
 * slot until `start` settles. A start with no creator (a person's own) or by
 * the Orchestrator runs at once, unlimited.
 */
export async function admitBotStart<T>(
  creator: TaskCreator | undefined,
  start: () => Promise<T>,
): Promise<T> {
  const botId = creator?.botId;
  if (botId === undefined || botId === APP_ADVISOR_BOT_ID) return start();
  const release = await withBotLock(botId, async () => {
    const limit = await botWorkLimit(botId);
    const reserved = liveReservations(botId);
    const active =
      reserved >= limit
        ? reserved
        : reserved + (await activeBotTaskCount(botId, limit - reserved));
    if (active >= limit) throw new BotWorkLimitError(limit);
    return reserve(botId);
  });
  try {
    return await start();
  } finally {
    release();
  }
}

/**
 * CAN-10100: the Bot's Work at once, read from its settings file at every
 * admission (never cached). The settings read keeps only 1, 2 or 3; a read
 * that fails gives the default, so a Bot never gets more from a bad file.
 */
async function botWorkLimit(botId: BotId): Promise<number> {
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
function withReadDeadline(read: Promise<number>): Promise<number> {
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
  let count = 0;
  for (const item of (await readProjectInventory()).items) {
    for (const task of await botTasksIn(item, botId)) {
      if (!(await isActive(task, runs, now))) continue;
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

async function isActive(
  task: BotTask,
  runs: ReadonlySet<string>,
  now: number,
): Promise<boolean> {
  if (runs.has(runKey(task.projectId, task.taskId))) return true;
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
  const age = now - Date.parse(task.createdAt);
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
