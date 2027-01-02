import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  AutomationPipelineTarget,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import {
  RETAINED_REMOVED_SCHEDULES,
  removedTarget,
  scheduleProvenanceRecords,
  type RemovedScheduleHistory,
  type RemovedScheduleOwner,
  type RemovedScheduleTarget,
  type SchedulePipelineSource,
} from '@canopy/core-runtime/node/automation/manage-policy';
import { isBotId, projectIdForBotId } from '@canopy/protocol/chat-targets';
import {
  normalizeWorkflowProvenanceLog,
  PERSON_WORKFLOW_ACTOR,
  type WorkflowProvenanceAuthor,
} from '@canopy/protocol/pipelines';
import { readCapturedAgentSender } from '../agent-messaging/sender-context';
import { workflowAuthorForAgentChat } from '../lib/workflow-provenance-author';
import { scheduledUserPipelineId } from './workflow-schedules';

export type { RemovedScheduleHistory };

export const DESKTOP_SCHEDULE_AUTHOR: WorkflowProvenanceAuthor = {
  actor: PERSON_WORKFLOW_ACTOR,
  via: 'desktop',
};

export const CONVERSION_SCHEDULE_AUTHOR: WorkflowProvenanceAuthor = {
  actor: { kind: 'system', reason: 'conversion' },
  via: 'desktop',
};

function legacyScheduleAuthor(
  activity: ScheduledActivity,
): WorkflowProvenanceAuthor | undefined {
  if (activity.agentAuthor)
    return workflowAuthorForAgentChat(activity.agentAuthor.chat);

  if (
    activity.action.type !== 'worktree_session_prompt' ||
    activity.action.purpose !== 'scheduled_send' ||
    activity.agentScheduledSend?.version !== 1
  )
    return undefined;

  const sender = readCapturedAgentSender(activity.agentScheduledSend)
    ?.provenance.sender;
  if (sender?.kind === 'project')
    return workflowAuthorForAgentChat({
      projectId: sender.projectId,
      worktreeId: sender.taskId,
      chatId: sender.chatId,
    });
  if (sender?.kind === 'bot' && isBotId(sender.botId))
    return workflowAuthorForAgentChat({
      projectId: projectIdForBotId(sender.botId),
      worktreeId: sender.taskId,
      chatId: sender.chatId,
    });
  return undefined;
}

const scheduleRecords = scheduleProvenanceRecords<ScheduledActivity>({
  legacyAuthor: legacyScheduleAuthor,
  facts: { scheduledUserPipelineId },
});

export function recordScheduleCreation(
  activity: ScheduledActivity,
  author: WorkflowProvenanceAuthor,
): void {
  scheduleRecords.recordScheduleCreation(activity, author);
}

type ScheduleAction = ScheduledActivity['action'];

export function recordScheduleEdit(
  previous: ScheduledActivity,
  next: ScheduledActivity,
  author: WorkflowProvenanceAuthor,
  currentWorktreeReferences: (action: ScheduleAction) => ScheduleAction,
): void {
  scheduleRecords.recordScheduleEdit(
    previous,
    next,
    author,
    currentWorktreeReferences,
  );
}

interface ScheduleInstallEntry {
  readonly created: boolean;
  before?: ScheduledActivity;
  readonly known: Set<string>;
}

export interface ScheduleInstallTransaction {
  readonly author: WorkflowProvenanceAuthor;
  readonly schedules: Map<string, ScheduleInstallEntry>;
  rollingBack: boolean;
  ended: boolean;
}

export const SCHEDULE_CHANGED_DURING_INSTALL =
  'The schedule changed while it was being installed. Try again.';

const scheduleInstall = new AsyncLocalStorage<ScheduleInstallTransaction>();

export function newScheduleInstall(
  author: WorkflowProvenanceAuthor,
): ScheduleInstallTransaction {
  return { author, schedules: new Map(), rollingBack: false, ended: false };
}

export function outsideScheduleInstall<T>(run: () => T): T {
  return scheduleInstall.exit(run);
}

export function runInScheduleInstall<T>(
  transaction: ScheduleInstallTransaction,
  run: () => Promise<T>,
): Promise<T> {
  return scheduleInstall.run(transaction, async () => {
    try {
      return await run();
    } finally {
      transaction.ended = true;
    }
  });
}

function runningInstall(): ScheduleInstallTransaction | undefined {
  const transaction = scheduleInstall.getStore();
  return transaction && !transaction.ended ? transaction : undefined;
}

export function trackInstallSchedule(
  transaction: ScheduleInstallTransaction,
  activity: Pick<ScheduledActivity, 'id' | 'updatedAt'>,
  created: boolean,
): void {
  transaction.schedules.set(activity.id, {
    created,
    known: new Set([activity.updatedAt]),
  });
}

export function noteInstallScheduleCreated(
  activity: Pick<ScheduledActivity, 'id' | 'updatedAt'>,
): void {
  const transaction = runningInstall();
  if (transaction && !transaction.rollingBack)
    trackInstallSchedule(transaction, activity, true);
}

export function installCreatedScheduleIds(
  transaction: ScheduleInstallTransaction,
): string[] {
  return [...transaction.schedules.entries()].flatMap(([id, entry]) =>
    entry.created ? [id] : [],
  );
}

export function installWrittenSchedules(
  transaction: ScheduleInstallTransaction,
): ScheduledActivity[] {
  return [...transaction.schedules.values()].flatMap((entry) =>
    !entry.created && entry.before !== undefined ? [entry.before] : [],
  );
}

export function isInstallScheduleCurrent(
  transaction: ScheduleInstallTransaction,
  activity: Pick<ScheduledActivity, 'id' | 'updatedAt'>,
): boolean {
  return (
    transaction.schedules.get(activity.id)?.known.has(activity.updatedAt) ??
    false
  );
}

export function scheduleInstallWriteRefusal(
  stored: ScheduledActivity,
): string | undefined {
  const transaction = runningInstall();
  if (!transaction) return undefined;
  const entry = transaction.schedules.get(stored.id);
  if (!entry) {
    if (!transaction.rollingBack)
      transaction.schedules.set(stored.id, {
        created: false,
        before: structuredClone(stored),
        known: new Set([stored.updatedAt]),
      });
    return undefined;
  }
  if (!entry.known.has(stored.updatedAt))
    return SCHEDULE_CHANGED_DURING_INSTALL;
  if (!entry.created && entry.before === undefined)
    entry.before = structuredClone(stored);
  return undefined;
}

export function recordScheduleWrite(
  previous: ScheduledActivity,
  next: ScheduledActivity,
  author: WorkflowProvenanceAuthor | null,
  currentWorktreeReferences: (action: ScheduleAction) => ScheduleAction,
): void {
  const transaction = runningInstall();
  const entry = transaction?.schedules.get(next.id);
  if (!transaction || !entry) {
    if (author)
      recordScheduleEdit(previous, next, author, currentWorktreeReferences);
    return;
  }
  entry.known.add(next.updatedAt);
  if (entry.created) return;
  const before = entry.before ?? previous;
  if (before.workflowProvenance === undefined) delete next.workflowProvenance;
  else next.workflowProvenance = structuredClone(before.workflowProvenance);
  if (!transaction.rollingBack && author)
    recordScheduleEdit(
      before,
      next,
      transaction.author,
      currentWorktreeReferences,
    );
}

type PipelineSource = SchedulePipelineSource;
type InstallSource = NonNullable<RemovedScheduleOwner['installedFrom']>;

function isPipelineSource(value: unknown): value is PipelineSource {
  return (
    value === 'bundled' ||
    value === 'user' ||
    value === 'project' ||
    value === 'shared' ||
    value === 'curated'
  );
}

function isInstallSource(value: unknown): value is InstallSource {
  return value === 'shared' || value === 'public' || value === 'curated';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function normalizePipelineTarget(
  value: unknown,
): AutomationPipelineTarget | undefined | false {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case 'global':
    case 'new_worktree':
    case 'project':
      return { kind: value.kind };
    case 'task':
      return typeof value.taskId === 'string'
        ? { kind: 'task', taskId: value.taskId }
        : false;
    default:
      return false;
  }
}

function normalizeRemovedScheduleTarget(
  value: unknown,
): RemovedScheduleTarget | undefined {
  if (!isRecord(value) || typeof value.pipelineId !== 'string')
    return undefined;
  const target = normalizePipelineTarget(value.target);
  const { workspaceId, pipelineSource, botId, chatId } = value;
  if (
    target === false ||
    !optionalString(workspaceId) ||
    !optionalString(botId) ||
    !optionalString(chatId) ||
    (pipelineSource !== undefined && !isPipelineSource(pipelineSource))
  )
    return undefined;
  return removedTarget({
    target,
    workspaceId,
    pipelineId: value.pipelineId,
    pipelineSource,
    botId,
    chatId,
  });
}

function normalizeRemovedScheduleOwner(
  value: unknown,
): RemovedScheduleOwner | undefined {
  if (!isRecord(value)) return undefined;
  const { executionContext, installedFrom, publicInstallContext } = value;
  if (
    !optionalString(executionContext) ||
    !optionalString(publicInstallContext) ||
    (installedFrom !== undefined && !isInstallSource(installedFrom))
  )
    return undefined;
  return {
    ...(executionContext !== undefined && { executionContext }),
    ...(installedFrom !== undefined && { installedFrom }),
    ...(publicInstallContext !== undefined && { publicInstallContext }),
  };
}

export function removedScheduleStandIn(
  entry: Pick<RemovedScheduleHistory, 'scheduleId' | 'target' | 'owner'>,
): ScheduledActivity | undefined {
  const { target, owner } = entry;
  if (!target || !owner || owner.installedFrom === 'shared') return undefined;
  const inputs = {
    ...(target.botId !== undefined && { bot_id: target.botId }),
    ...(target.chatId !== undefined && { chat_id: target.chatId }),
  };
  return {
    version: 1,
    id: entry.scheduleId,
    name: '',
    enabled: false,
    schedule: { kind: 'one_time', runAt: '', timezone: 'local' },
    action: {
      type: 'worktree_pipeline',
      ...(target.target !== undefined && { target: target.target }),
      ...(target.workspaceId !== undefined && {
        workspaceId: target.workspaceId,
      }),
      pipelineId: target.pipelineId,
      ...(target.pipelineSource !== undefined && {
        pipelineSource: target.pipelineSource,
      }),
      ...(Object.keys(inputs).length > 0 && { inputs }),
    },
    createdAt: '',
    updatedAt: '',
    failureCount: 0,
    ...(owner.executionContext !== undefined && {
      executionContext: owner.executionContext,
    }),
    ...(owner.installedFrom !== undefined && {
      installedFrom: {
        remoteId: '',
        contentHash: '',
        installedAt: '',
        sourceKind: owner.installedFrom,
      },
    }),
    ...(owner.publicInstallContext !== undefined && {
      publicInstallContext: owner.publicInstallContext,
    }),
  };
}

export function normalizeRemovedScheduleHistory(
  value: unknown,
): RemovedScheduleHistory[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const history = value
    .slice(-RETAINED_REMOVED_SCHEDULES)
    .flatMap((entry: unknown): RemovedScheduleHistory[] => {
      if (
        typeof entry !== 'object' ||
        entry === null ||
        !('scheduleId' in entry) ||
        typeof entry.scheduleId !== 'string' ||
        !('log' in entry)
      )
        return [];
      const log = normalizeWorkflowProvenanceLog(entry.log);
      if (!log) return [];
      const target =
        'target' in entry
          ? normalizeRemovedScheduleTarget(entry.target)
          : undefined;
      const owner =
        'owner' in entry
          ? normalizeRemovedScheduleOwner(entry.owner)
          : undefined;
      return [
        {
          scheduleId: entry.scheduleId,
          log,
          ...(target && owner && { target, owner }),
        },
      ];
    });
  return history.length > 0 ? history : undefined;
}

export function archiveScheduleHistory(
  history: readonly RemovedScheduleHistory[] | undefined,
  schedules: readonly ScheduledActivity[],
  author: WorkflowProvenanceAuthor,
  knownPipelineId?: string,
): RemovedScheduleHistory[] {
  return scheduleRecords.archiveScheduleHistory(
    history,
    schedules,
    author,
    knownPipelineId,
  );
}
