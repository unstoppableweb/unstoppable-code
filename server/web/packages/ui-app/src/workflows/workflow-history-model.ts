import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type {
  WorkflowChange,
  WorkflowHistoryActor,
  WorkflowHistoryChat,
  WorkflowHistoryEntry,
  WorkflowHistoryView,
  WorkflowSystemReason,
} from '@canopy/protocol/pipelines';
import { botTargetName } from '@canopy/protocol/ui-labels';
import { formatRunStarted } from './workflow-time';

export type WorkflowHistoryRowActor =
  | { readonly kind: 'you' }
  | { readonly kind: 'bot'; readonly name: string; readonly deleted: boolean }
  | { readonly kind: 'agent'; readonly projectName?: string }
  | { readonly kind: 'none' };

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
  readonly change: string;
  readonly schedule?: string;
  readonly chat?: WorkflowHistoryRowChat;
  readonly time: string;
}

export interface WorkflowHistoryModel {
  readonly rows: readonly WorkflowHistoryRow[];
  readonly dropped: number;
}

export interface WorkflowHistoryNames {
  readonly projectName: (projectId: string) => string | undefined;
  readonly botName: (botId: string) => string | undefined;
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
          actor.botId === APP_ADVISOR_BOT_ID
            ? botTargetName(actor.botId, names.botName)
            : (actor.name ?? 'A Bot'),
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

export function workflowHistoryDroppedLabel(dropped: number): string {
  return dropped === 1
    ? '1 older change isn’t kept'
    : `${String(dropped)} older changes aren’t kept`;
}
