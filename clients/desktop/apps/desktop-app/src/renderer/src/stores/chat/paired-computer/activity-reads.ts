import type {
  ActivityLiveBgTasksChatState,
  WorktreeSummaryData,
} from '@canopy/desktop-shared/types';
import type {
  LiveBgTasksChatRead,
  LiveBgTasksRead,
} from '../../liveBackgroundTaskStore';
import { qualifyPairedId } from './translate';

type ActivityLiveBgTask = ActivityLiveBgTasksChatState['liveTasks'][number];

/*
 * A paired task's live background tasks from that computer (CAN-7777),
 * untrusted: each reply and push becomes a fresh record of its known fields,
 * bounded, or is dropped.
 */

const TEXT_LIMIT = 512;
const LIST_LIMIT = 200;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One of that computer's own plain ids, never another authority's. */
export const isPairedLocalChatId = (id: string): boolean =>
  /^[^:/]{1,256}$/.test(id);

export const text = (value: unknown): string | null =>
  typeof value === 'string' ? value.slice(0, TEXT_LIMIT) : null;

const LIVE_TASK_TEXT_FIELDS = [
  'toolUseId',
  'description',
  'taskType',
  'workflowName',
  'phase',
  'summary',
] as const;

function pairedLiveTask(value: unknown): ActivityLiveBgTask[] {
  if (!isRecord(value)) return [];
  const taskId = text(value.taskId);
  if (taskId === null) return [];
  const task: ActivityLiveBgTask = { taskId };
  for (const field of LIVE_TASK_TEXT_FIELDS) {
    const fieldText = text(value[field]);
    if (fieldText !== null) task[field] = fieldText;
  }
  const { status } = value;
  if (status === 'pending' || status === 'running' || status === 'paused')
    task.status = status;
  return [task];
}

/**
 * One chat's live background tasks, or null when malformed; marked
 * `truncated` once its list reaches the cap: this window may have dropped
 * some, or that computer may have stopped its own list there (CAN-8846).
 */
export function pairedLiveChatState(
  value: unknown,
): LiveBgTasksChatRead | null {
  if (
    !isRecord(value) ||
    typeof value.sessionActive !== 'boolean' ||
    !Array.isArray(value.liveTasks)
  )
    return null;
  return {
    sessionActive: value.sessionActive,
    liveTasks: value.liveTasks.slice(0, LIST_LIMIT).flatMap(pairedLiveTask),
    ...(value.liveTasks.length >= LIST_LIMIT ? { truncated: true } : {}),
  };
}

/** A summary's prose crosses at most this long; its other text, TEXT_LIMIT. */
const SUMMARY_TEXT_LIMIT = 4_000;
/** As many highlights, and as many repos, as one summary carries. */
const SUMMARY_LIST_LIMIT = 50;

export const prose = (value: unknown): string | null =>
  typeof value === 'string' ? value.slice(0, SUMMARY_TEXT_LIMIT) : null;

export const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;

/** A task's summary from that computer, or null when malformed. */
export function pairedWorktreeSummary(
  value: unknown,
): WorktreeSummaryData | null {
  if (!isRecord(value) || !Array.isArray(value.highlights)) return null;
  const title = text(value.title);
  const description = prose(value.description);
  const generatedAt = text(value.generatedAt);
  const lastFullRefreshAt = text(value.lastFullRefreshAt);
  const turnCountAtGeneration = count(value.turnCountAtGeneration);
  const lastFullRefreshTurnCount = count(value.lastFullRefreshTurnCount);
  if (
    title === null ||
    description === null ||
    generatedAt === null ||
    lastFullRefreshAt === null ||
    turnCountAtGeneration === null ||
    lastFullRefreshTurnCount === null
  )
    return null;
  const summary: WorktreeSummaryData = {
    title,
    description,
    highlights: value.highlights
      .slice(0, SUMMARY_LIST_LIMIT)
      .flatMap((highlight) => prose(highlight) ?? []),
    generatedAt,
    turnCountAtGeneration,
    lastFullRefreshAt,
    lastFullRefreshTurnCount,
  };
  if (Array.isArray(value.repos))
    summary.repos = value.repos.slice(0, SUMMARY_LIST_LIMIT).flatMap((repo) => {
      if (!isRecord(repo)) return [];
      const name = text(repo.name);
      const repoDescription = prose(repo.description);
      return name === null || repoDescription === null
        ? []
        : [{ name, description: repoDescription }];
    });
  return summary;
}

/**
 * A task's live background tasks by chat, its chat ids qualified; a chat
 * that is malformed or names another authority is dropped. Marked
 * `truncatedChats` once its chats reach the cap, as a chat's tasks are.
 */
export function pairedLiveBgTasks(
  deviceId: string,
  value: unknown,
): LiveBgTasksRead | null {
  if (!isRecord(value) || !isRecord(value.chats)) return null;
  const entries = Object.entries(value.chats);
  const chats: Record<string, LiveBgTasksChatRead> = {};
  for (const [chatId, state] of entries.slice(0, LIST_LIMIT)) {
    const parsed = pairedLiveChatState(state);
    // A key that can't be qualified drops alone.
    if (parsed !== null && isPairedLocalChatId(chatId))
      chats[qualifyPairedId(deviceId, chatId)] = parsed;
  }
  return {
    chats,
    ...(entries.length >= LIST_LIMIT ? { truncatedChats: true } : {}),
  };
}
