import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type {
  AutomationPipelineTarget,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type { PipelineAutomationAction } from '@canopy/desktop-shared/lib/automation-pipeline-target';
import { isBotId, projectIdForBotId } from '@canopy/protocol/chat-targets';
import {
  appendWorkflowProvenanceEvent,
  normalizeWorkflowProvenanceLog,
  PERSON_WORKFLOW_ACTOR,
  workflowProvenanceEvent,
  type WorkflowProvenanceAuthor,
  type WorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';
import { readCapturedAgentSender } from '../agent-messaging/sender-context';
import { workflowAuthorForAgentChat } from '../lib/workflow-provenance-author';
import { scheduledUserPipelineId } from './workflow-schedules';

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

function created(
  activity: ScheduledActivity,
  author: WorkflowProvenanceAuthor,
  pipelineId = scheduledUserPipelineId(activity),
): WorkflowProvenanceLog {
  return appendWorkflowProvenanceEvent(
    undefined,
    workflowProvenanceEvent('created', author, {
      at: activity.createdAt,
      pipelineId,
    }),
  );
}

function previousLog(
  activity: ScheduledActivity,
  pipelineId = scheduledUserPipelineId(activity),
): WorkflowProvenanceLog {
  return (
    activity.workflowProvenance ??
    created(
      activity,
      legacyScheduleAuthor(activity) ?? {
        actor: { kind: 'system', reason: 'migration' },
        via: 'desktop',
      },
      pipelineId,
    )
  );
}

export function recordScheduleCreation(
  activity: ScheduledActivity,
  author: WorkflowProvenanceAuthor,
): void {
  activity.workflowProvenance = created(activity, author);
}

type ScheduleAction = ScheduledActivity['action'];

function scheduleSettings(
  activity: ScheduledActivity,
  currentWorktreeReferences: (action: ScheduleAction) => ScheduleAction,
): unknown[] {
  return [
    currentWorktreeReferences(activity.action),
    activity.schedule,
    activity.ifCommand,
    activity.dependencies,
    activity.targetRequirement,
    activity.targetRequirementCleared,
    activity.installedFrom,
  ];
}

/**
 * `currentWorktreeReferences` resolves saved worktree references, so a stored
 * legacy name and the UUID an update canonicalized it to compare equal.
 */
export function recordScheduleEdit(
  previous: ScheduledActivity,
  next: ScheduledActivity,
  author: WorkflowProvenanceAuthor,
  currentWorktreeReferences: (action: ScheduleAction) => ScheduleAction,
): void {
  const settingsChanged = !isDeepStrictEqual(
    scheduleSettings(previous, currentWorktreeReferences),
    scheduleSettings(next, currentWorktreeReferences),
  );
  const renamed = previous.name !== next.name;
  const toggled = previous.enabled !== next.enabled;
  if (
    !settingsChanged &&
    !renamed &&
    !toggled &&
    isDeepStrictEqual(previous.agentAuthor, next.agentAuthor)
  )
    return;
  const change =
    !settingsChanged && renamed && !toggled
      ? 'renamed'
      : !settingsChanged && !renamed && toggled
        ? next.enabled
          ? 'schedule_switched_on'
          : 'schedule_switched_off'
        : 'schedule_changed';
  const previousPipelineId = scheduledUserPipelineId(previous);
  const pipelineId = scheduledUserPipelineId(next);
  next.workflowProvenance = appendWorkflowProvenanceEvent(
    previousLog(previous),
    workflowProvenanceEvent(change, author, {
      at: next.updatedAt,
      pipelineId,
      previousPipelineId:
        previousPipelineId === pipelineId ? undefined : previousPipelineId,
    }),
  );
}

/**
 * CAN-8147: one shared automation install and the schedules it writes. The
 * install's writes to a schedule it found record one event from that
 * schedule as it was, by the person who installed; its writes to a schedule
 * it created record none past the creation. A rollback puts the history
 * back exactly. A write by anyone else since the install read the schedule
 * refuses the install's next write, so neither the install nor its rollback
 * overwrites a newer save.
 */
interface ScheduleInstallEntry {
  readonly created: boolean;
  /** The stored record before the install's first write to it. */
  before?: ScheduledActivity;
  /** The `updatedAt` values the install read or wrote. */
  readonly known: Set<string>;
}

export interface ScheduleInstallTransaction {
  readonly author: WorkflowProvenanceAuthor;
  readonly schedules: Map<string, ScheduleInstallEntry>;
  rollingBack: boolean;
  /**
   * Set once the install answers. Work it started that runs later, such as
   * a timer, inherits its async scope and must not be treated as the install.
   */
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

/** Runs `run` outside any install transaction (work that outlives one). */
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

/** The install running in this async scope, if it has not answered yet. */
function runningInstall(): ScheduleInstallTransaction | undefined {
  const transaction = scheduleInstall.getStore();
  return transaction && !transaction.ended ? transaction : undefined;
}

/** Adds a schedule the install read (`created` false) or just created. */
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

/** A schedule the running install creates, tracked as its own. */
export function noteInstallScheduleCreated(
  activity: Pick<ScheduledActivity, 'id' | 'updatedAt'>,
): void {
  const transaction = runningInstall();
  if (transaction && !transaction.rollingBack)
    trackInstallSchedule(transaction, activity, true);
}

/**
 * Each schedule the install created, including one whose create committed
 * before its call failed.
 */
export function installCreatedScheduleIds(
  transaction: ScheduleInstallTransaction,
): string[] {
  return [...transaction.schedules.entries()].flatMap(([id, entry]) =>
    entry.created ? [id] : [],
  );
}

/** Each schedule the install found and then wrote, as it was before. */
export function installWrittenSchedules(
  transaction: ScheduleInstallTransaction,
): ScheduledActivity[] {
  return [...transaction.schedules.values()].flatMap((entry) =>
    !entry.created && entry.before !== undefined ? [entry.before] : [],
  );
}

/** Whether `activity` is still as the install last read or wrote it. */
export function isInstallScheduleCurrent(
  transaction: ScheduleInstallTransaction,
  activity: Pick<ScheduledActivity, 'id' | 'updatedAt'>,
): boolean {
  return (
    transaction.schedules.get(activity.id)?.known.has(activity.updatedAt) ??
    false
  );
}

/**
 * Checked inside a schedule write's mutation: a refusal when the running
 * install tracks `stored` and someone else has saved it since.
 */
export function scheduleInstallWriteRefusal(
  stored: ScheduledActivity,
): string | undefined {
  const transaction = runningInstall();
  if (!transaction) return undefined;
  const entry = transaction.schedules.get(stored.id);
  if (!entry) {
    // Another schedule the install changes in passing, such as one renamed
    // with the bundled workflow it runs, is its own from here on.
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

/**
 * Records a schedule write's history: {@link recordScheduleEdit} by
 * `author`, unless a running install tracks the schedule.
 */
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

/**
 * CAN-8143: where a removed schedule ran its workflow, kept with its
 * history: the fields of its `worktree_pipeline` action the read rule
 * decides on. `botId` and `chatId` are its `bot_id` and `chat_id` inputs;
 * no other input or setting is kept.
 */
export interface RemovedScheduleTarget {
  readonly target?: AutomationPipelineTarget;
  readonly workspaceId?: string;
  readonly pipelineId: string;
  readonly pipelineSource?: PipelineAutomationAction['pipelineSource'];
  readonly botId?: string;
  readonly chatId?: string;
}

/** CAN-8143: who a removed schedule belonged to, kept with its history. */
export interface RemovedScheduleOwner {
  /** Its saved owner context; absent reads as Personal, as it did live. */
  readonly executionContext?: string;
  /** The kind of share it was installed from; absent when made here. */
  readonly installedFrom?: 'shared' | 'public' | 'curated';
  /** The context a public or curated install belongs to. */
  readonly publicInstallContext?: string;
}

export interface RemovedScheduleHistory {
  readonly scheduleId: string;
  readonly log: WorkflowProvenanceLog;
  /**
   * Both present, or both absent: a schedule removed before CAN-8143, or
   * one that ran no workflow when removed, keeps neither.
   */
  readonly target?: RemovedScheduleTarget;
  readonly owner?: RemovedScheduleOwner;
}

const RETAINED_REMOVED_SCHEDULES = 50;

type PipelineSource = NonNullable<PipelineAutomationAction['pipelineSource']>;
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

/** The target without its absent fields, so it serializes as it reads. */
function removedTarget(fields: {
  target: AutomationPipelineTarget | undefined;
  workspaceId: string | undefined;
  pipelineId: string;
  pipelineSource: PipelineAutomationAction['pipelineSource'];
  botId: string | undefined;
  chatId: string | undefined;
}): RemovedScheduleTarget {
  return {
    ...(fields.target !== undefined && { target: fields.target }),
    ...(fields.workspaceId !== undefined && {
      workspaceId: fields.workspaceId,
    }),
    pipelineId: fields.pipelineId,
    ...(fields.pipelineSource !== undefined && {
      pipelineSource: fields.pipelineSource,
    }),
    ...(fields.botId !== undefined && { botId: fields.botId }),
    ...(fields.chatId !== undefined && { chatId: fields.chatId }),
  };
}

/**
 * The target and owner a removed schedule keeps (CAN-8143), read from the
 * record as it was stored when removed. Only a schedule that ran a workflow
 * keeps them: its history is the only one a workflow's history reads.
 */
function removedScheduleAccess(
  activity: ScheduledActivity,
): Pick<RemovedScheduleHistory, 'target' | 'owner'> {
  const { action } = activity;
  if (action.type !== 'worktree_pipeline') return {};
  const install = activity.installedFrom;
  return {
    target: removedTarget({
      target: structuredClone(action.target),
      workspaceId: action.workspaceId,
      pipelineId: action.pipelineId,
      pipelineSource: action.pipelineSource,
      botId: action.inputs?.bot_id,
      chatId: action.inputs?.chat_id,
    }),
    owner: {
      ...(activity.executionContext !== undefined && {
        executionContext: activity.executionContext,
      }),
      // A legacy install names no kind; it came from a team share.
      ...(install !== undefined && {
        installedFrom: install.sourceKind ?? 'shared',
      }),
      ...(activity.publicInstallContext !== undefined && {
        publicInstallContext: activity.publicInstallContext,
      }),
    },
  };
}

/**
 * A stand-in schedule with a removed schedule's kept target and owner and
 * nothing else, for the read rule live schedules go through (CAN-8143). It
 * is never stored, listed or run. `undefined` when the entry keeps no
 * target or owner, or came from a team share: that install's access is
 * checked by asking the server and recording the install, which a read of
 * a removed schedule must not do, so it stays left out.
 */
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
      // A target or owner that doesn't read back drops both: the history
      // stays, left out of reads, as one kept before CAN-8143.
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
  return [
    ...(history ?? []),
    ...schedules.map((activity) => ({
      scheduleId: activity.id,
      log: appendWorkflowProvenanceEvent(
        previousLog(activity, knownPipelineId),
        workflowProvenanceEvent('schedule_removed', author, {
          pipelineId: knownPipelineId ?? scheduledUserPipelineId(activity),
        }),
      ),
      // CAN-8143: in the same entry, so the same write keeps all three.
      ...removedScheduleAccess(activity),
    })),
  ].slice(-RETAINED_REMOVED_SCHEDULES);
}
