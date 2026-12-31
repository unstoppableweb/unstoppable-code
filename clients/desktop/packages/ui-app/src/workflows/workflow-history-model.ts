/**
 * The Workflow page's History rows (BOTS-17, CAN-7409): who changed a
 * workflow or one of its schedules, what changed and when, newest first.
 * Pure: the host reads the log and supplies names it knows now.
 */
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type {
  WorkflowChange,
  WorkflowHistoryActor,
  WorkflowHistoryChat,
  WorkflowHistoryEntry,
  WorkflowHistoryView,
  WorkflowSystemReason,
} from '@canopy/protocol/pipelines';
import { formatRunStarted } from './workflow-time';

/** Who made a change, as its row names it. */
export type WorkflowHistoryRowActor =
  | { readonly kind: 'you' }
  | { readonly kind: 'bot'; readonly name: string; readonly deleted: boolean }
  | { readonly kind: 'agent'; readonly projectName?: string }
  /** The app itself (an install, a conversion, the start of the log). */
  | { readonly kind: 'none' };

/** The chat that made a change: one to open, or one that is gone. */
export type WorkflowHistoryRowChat =
  | {
      readonly kind: 'open';
      readonly title: string;
      readonly chat: Omit<WorkflowHistoryChat, 'title'>;
    }
  | { readonly kind: 'deleted' };

export interface WorkflowHistoryRow {
  readonly key: string;
  readonly actor: WorkflowHistoryRowActor;
  /** The change in plain words: "Edited", "Schedule added". */
  readonly change: string;
  /** The schedule a schedule change was made to, by name. */
  readonly schedule?: string;
  readonly chat?: WorkflowHistoryRowChat;
  /** When, as the Runs list shows a start time. */
  readonly time: string;
}

export interface WorkflowHistoryModel {
  readonly rows: readonly WorkflowHistoryRow[];
  /** Older changes the log no longer keeps. */
  readonly dropped: number;
}

export interface WorkflowHistoryNames {
  /** A project's name now, for "An agent in {project}". */
  readonly projectName: (projectId: string) => string | undefined;
  /** A current schedule's name. */
  readonly scheduleName: (scheduleId: string) => string | undefined;
}

export const WORKFLOW_HISTORY_DELETED_CHAT = 'a deleted chat';
export const WORKFLOW_HISTORY_REMOVED_SCHEDULE = 'A removed schedule';
export const WORKFLOW_HISTORY_UNNAMED_SCHEDULE = 'A schedule';

const CHANGE_LABELS: Readonly<Record<WorkflowChange, string>> = {
  created: 'Created',
  edited: 'Edited',
  renamed: 'Renamed',
  made_yours: 'Made yours',
  schedule_added: 'Schedule added',
  schedule_changed: 'Schedule changed',
  schedule_switched_on: 'Schedule turned on',
  schedule_switched_off: 'Schedule turned off',
  schedule_removed: 'Schedule removed',
};

/** What the app itself did, in place of the change's own wording. */
const SYSTEM_CHANGE_LABELS: Readonly<
  Record<WorkflowSystemReason, Partial<Record<WorkflowChange, string>>>
> = {
  install: { created: 'Installed', schedule_added: 'Installed' },
  conversion: {
    created: 'Converted from a chat schedule',
    schedule_added: 'Converted from a chat schedule',
  },
  migration: {
    created: 'Saved before history was kept',
    schedule_added: 'Saved before history was kept',
  },
};

function changeLabel(entry: WorkflowHistoryEntry): string {
  if (entry.actor.kind === 'system') {
    const label = SYSTEM_CHANGE_LABELS[entry.actor.reason][entry.change];
    if (label !== undefined) return label;
  }
  return CHANGE_LABELS[entry.change];
}

function chatOf(actor: WorkflowHistoryActor): WorkflowHistoryChat | undefined {
  return actor.kind === 'bot' ||
    actor.kind === 'agent' ||
    actor.kind === 'workflow_assistant'
    ? actor.chat
    : undefined;
}

function rowActor(
  actor: WorkflowHistoryActor,
  names: WorkflowHistoryNames,
): WorkflowHistoryRowActor {
  switch (actor.kind) {
    case 'person':
      return { kind: 'you' };
    case 'bot':
      return {
        kind: 'bot',
        name:
          actor.name ??
          (actor.botId === APP_ADVISOR_BOT_ID ? ORCHESTRATOR_LABEL : 'A Bot'),
        deleted: actor.deleted === true,
      };
    case 'agent':
    case 'workflow_assistant': {
      const projectName = actor.chat
        ? names.projectName(actor.chat.projectId)
        : undefined;
      return projectName === undefined
        ? { kind: 'agent' }
        : { kind: 'agent', projectName };
    }
    case 'web_mcp':
      return { kind: 'agent' };
    case 'system':
      return { kind: 'none' };
  }
}

function rowChat(
  chat: WorkflowHistoryChat | undefined,
): WorkflowHistoryRowChat | undefined {
  if (chat === undefined) return undefined;
  if (chat.title === null) return { kind: 'deleted' };
  const { title, ...address } = chat;
  return { kind: 'open', title, chat: address };
}

function scheduleLabel(
  schedule: NonNullable<WorkflowHistoryEntry['schedule']>,
  names: WorkflowHistoryNames,
): string {
  if (schedule.removed) return WORKFLOW_HISTORY_REMOVED_SCHEDULE;
  return (
    names.scheduleName(schedule.scheduleId) ?? WORKFLOW_HISTORY_UNNAMED_SCHEDULE
  );
}

/** The History rows, in the log's order (newest first). */
export function workflowHistoryModel(
  view: WorkflowHistoryView,
  names: WorkflowHistoryNames,
  now: number,
  locale?: string,
): WorkflowHistoryModel {
  return {
    rows: view.entries.map((entry, index): WorkflowHistoryRow => {
      const chat = rowChat(chatOf(entry.actor));
      return {
        key: `${String(index)}:${entry.at}`,
        actor: rowActor(entry.actor, names),
        change: changeLabel(entry),
        ...(entry.schedule
          ? { schedule: scheduleLabel(entry.schedule, names) }
          : {}),
        ...(chat ? { chat } : {}),
        time: formatRunStarted(Date.parse(entry.at), now, locale),
      };
    }),
    dropped: Math.max(0, view.dropped),
  };
}

/**
 * Who added a schedule to the workflow, for its row's "Added by" line
 * (BOTS-17): the newest `schedule_added` entry for that schedule, so a
 * schedule moved away and back names whoever added it back. `undefined` when
 * the History has no such entry or the app itself added it (an install, a
 * conversion or the start of the log): the row then shows no line.
 */
export function workflowScheduleAddedBy(
  view: WorkflowHistoryView,
  scheduleId: string,
  names: WorkflowHistoryNames,
): Exclude<WorkflowHistoryRowActor, { kind: 'none' }> | undefined {
  const entry = view.entries.find(
    (candidate) =>
      candidate.change === 'schedule_added' &&
      candidate.schedule?.scheduleId === scheduleId &&
      !candidate.schedule.removed,
  );
  if (entry === undefined) return undefined;
  const actor = rowActor(entry.actor, names);
  return actor.kind === 'none' ? undefined : actor;
}

/** The note under a trimmed History: "3 older changes aren’t kept". */
export function workflowHistoryDroppedLabel(dropped: number): string {
  return dropped === 1
    ? '1 older change isn’t kept'
    : `${String(dropped)} older changes aren’t kept`;
}
