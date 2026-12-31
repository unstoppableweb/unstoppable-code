import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  isReviewHeld,
  isSharedBotWorkflowId,
  REVIEW_HOLD_UNFINISHED_MESSAGE,
  REVIEW_HOLD_WORKFLOW_MESSAGE,
} from '../bots/share/review-hold';
import { isRecord } from '../type-guards';

export interface ScheduleFactsMetadata {
  readonly ownerAutomationId?: unknown;
  readonly workflowPage?: unknown;
  readonly agentHidden?: unknown;
}

export interface ScheduleFactsLookups {
  readonly metadataOf: (pipelineId: string) => ScheduleFactsMetadata;
  readonly hasStoredUserPipeline: (pipelineId: string) => boolean;
}

export interface ScheduleFactsActivity {
  readonly id: string;
  readonly action?: unknown;
  readonly installedFrom?: unknown;
  readonly agentAuthor?: unknown;
  readonly reviewHold?: unknown;
}

export type StoredScheduleDocumentKind =
  | 'absent'
  | 'stored'
  | 'unlisted'
  | 'unreadable';

export interface HeldWorkflowDelete {
  readonly pipelineId: string;
  readonly way: 'refuse' | 'with-workflow';
}

function member(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

export interface ScheduleTarget {
  readonly projectId?: string;
  readonly worktreeId: string;
}

export interface ScheduleTargets {
  readonly targets: readonly ScheduleTarget[];
  readonly understood: boolean;
}

const PIPELINE_SOURCES: ReadonlySet<unknown> = new Set([
  undefined,
  'bundled',
  'user',
  'project',
  'shared',
  'curated',
]);

export function scheduleTargets(
  action: unknown,
  coworkProjectOf: (projectId: string) => string = (projectId) => projectId,
): ScheduleTargets {
  const targets: ScheduleTarget[] = [];
  let understood = true;
  const optional = (value: unknown): string | undefined => {
    if (value === undefined || value === null) return undefined;
    if (typeof value === 'string') return value.trim() || undefined;
    understood = false;
    return undefined;
  };
  const required = (value: unknown): string | undefined => {
    const id = optional(value);
    if (id === undefined) understood = false;
    return id;
  };
  const add = (projectId?: string, worktreeId?: string): void => {
    if (worktreeId === undefined) return;
    targets.push({ ...(projectId && { projectId }), worktreeId });
  };
  const addInputs = (value: unknown, workspaceId: string | undefined): void => {
    if (value === undefined || value === null) return;
    if (!isRecord(value)) {
      understood = false;
      return;
    }
    const projectId = optional(value.project_id);
    const botId = optional(value.bot_id);
    const anyProject = projectId === undefined || botId !== undefined;
    for (const name of ['task_id', 'base_task_id', 'base_worktree_id']) {
      const worktreeId = optional(value[name]);
      if (anyProject) add(undefined, worktreeId);
      if (workspaceId) add(workspaceId, worktreeId);
      if (projectId) {
        add(projectId, worktreeId);
        add(coworkProjectOf(projectId), worktreeId);
      }
    }
  };
  switch (member(action, 'type')) {
    case 'worktree_session_prompt':
      add(
        required(member(action, 'workspaceId')),
        required(member(action, 'worktreeId')),
      );
      break;
    case 'worktree_prompt':
      add(
        required(member(action, 'workspaceId')),
        optional(member(action, 'existingWorktreeId')) ??
          optional(member(action, 'baseWorktreeId')),
      );
      break;
    case 'standalone_prompt': {
      const projectId = required(member(action, 'chatProjectId'));
      add(
        projectId && coworkProjectOf(projectId),
        optional(member(action, 'workEntryId')),
      );
      break;
    }
    case 'app_advisor_prompt':
      add(APP_ADVISOR_PROJECT_ID, optional(member(action, 'workEntryId')));
      break;
    case 'pipeline_execution_resume':
      add(
        optional(member(action, 'projectId')),
        optional(member(action, 'worktreeId')),
      );
      break;
    case 'worktree_pipeline': {
      const target = member(action, 'target');
      const kind = member(target, 'kind');
      const known =
        target === undefined ||
        kind === 'global' ||
        kind === 'new_worktree' ||
        kind === 'task' ||
        kind === 'project';
      if (!known) understood = false;
      const taskId =
        kind === 'task' ? required(member(target, 'taskId')) : undefined;
      const saved = member(action, 'workspaceId');
      const workspaceId =
        kind === 'global'
          ? undefined
          : kind === 'task'
            ? required(saved)
            : optional(saved);
      add(workspaceId, taskId ?? optional(member(action, 'baseWorktreeId')));
      addInputs(member(action, 'inputs'), workspaceId);
      if (!PIPELINE_SOURCES.has(member(action, 'pipelineSource')))
        understood = false;
      break;
    }
    default:
      understood = false;
  }
  return { targets, understood };
}

function chatAddress(
  author: unknown,
): { projectId: unknown; worktreeId: unknown; chatId: unknown } | undefined {
  const chat = member(author, 'chat');
  return isRecord(chat)
    ? {
        projectId: chat.projectId,
        worktreeId: chat.worktreeId,
        chatId: chat.chatId,
      }
    : undefined;
}

export function runsAsAuthor(
  author: unknown,
  pipelineAuthor: unknown,
): boolean {
  if (author === undefined) return true;
  const own = chatAddress(author);
  const theirs = chatAddress(pipelineAuthor);
  return (
    own !== undefined &&
    theirs !== undefined &&
    typeof own.chatId === 'string' &&
    own.projectId === theirs.projectId &&
    own.worktreeId === theirs.worktreeId &&
    own.chatId === theirs.chatId
  );
}

export function usesInputOnlyInRunScripts(
  pipeline: unknown,
  key: string,
): boolean {
  const access = (scope: string, rawName: string): string => {
    const name = rawName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return `\\b${scope}(?:\\.${name}\\b|\\[\\s*['"]${name}['"]\\s*\\])`;
  };
  const pattern = (scope: string, name: string): RegExp =>
    new RegExp(`\\$\\{\\{[^}]*${access(scope, name)}[^}]*\\}\\}`);
  const input = pattern('inputs', key);
  const bareInput = new RegExp(access('inputs', key));
  const mentions = (value: unknown, reference: RegExp): boolean => {
    if (typeof value === 'string') return reference.test(value);
    if (Array.isArray(value))
      return value.some((entry) => mentions(entry, reference));
    if (isRecord(value))
      return Object.values(value).some((entry) => mentions(entry, reference));
    return false;
  };
  if (!isRecord(pipeline)) return false;
  const fields: { kind: 'run' | 'if' | 'env' | 'other'; value: unknown }[] = [];
  const add = (field: string, value: unknown, inStep = false): void => {
    fields.push({
      kind:
        field === 'if'
          ? 'if'
          : inStep && field === 'run'
            ? 'run'
            : field === 'env'
              ? 'env'
              : 'other',
      value,
    });
  };
  for (const [field, value] of Object.entries(pipeline)) {
    if (field !== 'jobs') {
      add(field, value);
      continue;
    }
    if (!isRecord(value)) return false;
    for (const job of Object.values(value)) {
      if (!isRecord(job)) continue;
      for (const [jobField, jobValue] of Object.entries(job)) {
        if (jobField !== 'steps') {
          add(jobField, jobValue);
          continue;
        }
        if (!Array.isArray(jobValue)) continue;
        for (const step of jobValue) {
          if (!isRecord(step)) continue;
          for (const [stepField, stepValue] of Object.entries(step))
            add(stepField, stepValue, true);
        }
      }
    }
  }
  const carriers = new Set<string>();
  for (const field of fields) {
    if (field.kind !== 'env' || !isRecord(field.value)) continue;
    for (const [name, value] of Object.entries(field.value))
      if (mentions(value, input)) carriers.add(name);
  }
  let read = false;
  for (const field of fields) {
    if (field.kind === 'run') {
      read ||= mentions(field.value, input);
      continue;
    }
    if (field.kind === 'if') {
      read ||= mentions(field.value, bareInput);
      continue;
    }
    if (field.kind === 'env') continue;
    if (mentions(field.value, input)) return false;
    for (const name of carriers)
      if (mentions(field.value, pattern('env', name))) return false;
  }
  return read || carriers.size > 0;
}

export interface WorkflowScheduleFacts {
  scheduledUserPipelineId(
    activity: Pick<ScheduleFactsActivity, 'action'>,
  ): string | undefined;
  pipelineOwnerRecord<A extends ScheduleFactsActivity>(
    activities: readonly A[],
    pipelineId: string,
    metadata?: ScheduleFactsMetadata,
  ): A | undefined;
  installedPipelineOwner<A extends ScheduleFactsActivity>(
    activities: readonly A[],
    pipelineId: string,
    metadata?: ScheduleFactsMetadata,
  ): A | undefined;
  inheritedInstallOwner<A extends ScheduleFactsActivity>(
    activities: readonly A[],
    activity: Pick<ScheduleFactsActivity, 'id' | 'action'>,
  ): A | undefined;
  scheduleInstallHolder<A extends ScheduleFactsActivity>(
    activities: readonly A[],
    activity: ScheduleFactsActivity,
  ): A | undefined;
  bundledPackageHolder<A extends ScheduleFactsActivity>(
    activities: readonly A[],
    activity: A,
  ): A | undefined;
  relatedScheduleHoldScope(
    activities: readonly ScheduleFactsActivity[],
    activity: ScheduleFactsActivity,
  ): { scheduleIds: string[]; pipelineIds: string[] };
  pipelineSchedules<A extends ScheduleFactsActivity>(
    activities: readonly A[],
    pipelineId: string,
  ): A[];
  isSharedByOtherSchedules(
    activities: readonly ScheduleFactsActivity[],
    owner: Pick<ScheduleFactsActivity, 'id'>,
    pipelineId: string,
  ): boolean;
  reviewHeldWorkflowRefusal(
    activities: readonly ScheduleFactsActivity[],
    pipelineId: string,
  ): string | undefined;
  heldWorkflowDelete(
    activities: readonly ScheduleFactsActivity[],
    activity: ScheduleFactsActivity,
    keepPipeline: boolean,
    storedDocumentKind: (pipelineId: string) => StoredScheduleDocumentKind,
  ): HeldWorkflowDelete | undefined;
}

export function workflowScheduleFacts(
  lookups: ScheduleFactsLookups,
): WorkflowScheduleFacts {
  const scheduledUserPipelineId = (
    activity: Pick<ScheduleFactsActivity, 'action'>,
  ): string | undefined => {
    const { action } = activity;
    if (!isRecord(action) || action.type !== 'worktree_pipeline')
      return undefined;
    const { pipelineId } = action;
    if (typeof pipelineId !== 'string' || pipelineId.length === 0)
      return undefined;
    if (action.pipelineSource === 'user') return pipelineId;
    if (action.pipelineSource !== undefined) return undefined;
    const metadata = lookups.metadataOf(pipelineId);
    if (
      metadata.ownerAutomationId !== undefined ||
      metadata.workflowPage === true ||
      metadata.agentHidden === true
    )
      return pipelineId;
    const noProject =
      member(action.target, 'kind') === 'global' ||
      (action.target === undefined && action.workspaceId === undefined);
    return noProject && lookups.hasStoredUserPipeline(pipelineId)
      ? pipelineId
      : undefined;
  };

  const pipelineOwnerRecord = <A extends ScheduleFactsActivity>(
    activities: readonly A[],
    pipelineId: string,
    metadata: ScheduleFactsMetadata = lookups.metadataOf(pipelineId),
  ): A | undefined => {
    const { ownerAutomationId } = metadata;
    if (ownerAutomationId === undefined) return undefined;
    return activities.find(
      (activity) =>
        activity.id === ownerAutomationId &&
        scheduledUserPipelineId(activity) === pipelineId,
    );
  };

  const installedPipelineOwner = <A extends ScheduleFactsActivity>(
    activities: readonly A[],
    pipelineId: string,
    metadata: ScheduleFactsMetadata = lookups.metadataOf(pipelineId),
  ): A | undefined => {
    const owner = pipelineOwnerRecord(activities, pipelineId, metadata);
    return owner?.installedFrom !== undefined ? owner : undefined;
  };

  const inheritedInstallOwner = <A extends ScheduleFactsActivity>(
    activities: readonly A[],
    activity: Pick<ScheduleFactsActivity, 'id' | 'action'>,
  ): A | undefined => {
    const pipelineId = scheduledUserPipelineId(activity);
    if (pipelineId === undefined) return undefined;
    const owner = installedPipelineOwner(activities, pipelineId);
    return owner !== undefined && owner.id !== activity.id ? owner : undefined;
  };

  const scheduleInstallHolder = <A extends ScheduleFactsActivity>(
    activities: readonly A[],
    activity: ScheduleFactsActivity,
  ): A | undefined => {
    const pipelineId = scheduledUserPipelineId(activity);
    if (pipelineId === undefined) return undefined;
    const owner = installedPipelineOwner(activities, pipelineId);
    if (
      owner === undefined ||
      member(owner.installedFrom, 'capabilityPackage') === undefined
    )
      return undefined;
    if (
      owner.id !== activity.id &&
      !runsAsAuthor(activity.agentAuthor, owner.agentAuthor)
    )
      return undefined;
    return owner;
  };

  const bundledPackageHolder = <A extends ScheduleFactsActivity>(
    activities: readonly A[],
    activity: A,
  ): A | undefined => {
    const { action } = activity;
    if (!isRecord(action) || action.type !== 'worktree_pipeline')
      return undefined;
    if (
      action.pipelineSource === 'user' &&
      typeof action.pipelineId === 'string' &&
      member(activity.installedFrom, 'bundledPipelineLocalId') ===
        action.pipelineId
    )
      return activity;
    const pipelineId = scheduledUserPipelineId(activity);
    const holder = scheduleInstallHolder(activities, activity);
    return pipelineId !== undefined &&
      holder !== undefined &&
      holder.id !== activity.id &&
      member(holder.installedFrom, 'bundledPipelineLocalId') === pipelineId
      ? holder
      : undefined;
  };

  const relatedScheduleHoldScope = (
    activities: readonly ScheduleFactsActivity[],
    activity: ScheduleFactsActivity,
  ): { scheduleIds: string[]; pipelineIds: string[] } => {
    const scheduleIds = new Set<string>([activity.id]);
    const pipelineIds = new Set<string>();
    const userPipelineId = scheduledUserPipelineId(activity);
    if (userPipelineId !== undefined) {
      pipelineIds.add(userPipelineId);
      const owner = pipelineOwnerRecord(activities, userPipelineId);
      if (owner) scheduleIds.add(owner.id);
    }
    const bundledPipelineLocalId = member(
      activity.installedFrom,
      'bundledPipelineLocalId',
    );
    if (typeof bundledPipelineLocalId === 'string')
      pipelineIds.add(bundledPipelineLocalId);
    const bundledHolder = bundledPackageHolder(activities, activity);
    if (bundledHolder) scheduleIds.add(bundledHolder.id);
    const install = scheduleInstallHolder(activities, activity);
    if (install) scheduleIds.add(install.id);
    const inherited = inheritedInstallOwner(activities, activity);
    if (inherited) scheduleIds.add(inherited.id);
    return {
      scheduleIds: Array.from(scheduleIds),
      pipelineIds: Array.from(pipelineIds),
    };
  };

  const pipelineSchedules = <A extends ScheduleFactsActivity>(
    activities: readonly A[],
    pipelineId: string,
  ): A[] =>
    activities.filter(
      (activity) => scheduledUserPipelineId(activity) === pipelineId,
    );

  const isSharedByOtherSchedules = (
    activities: readonly ScheduleFactsActivity[],
    owner: Pick<ScheduleFactsActivity, 'id'>,
    pipelineId: string,
  ): boolean =>
    pipelineSchedules(activities, pipelineId).some(
      (activity) => activity.id !== owner.id,
    );

  const reviewHeldWorkflowRefusal = (
    activities: readonly ScheduleFactsActivity[],
    pipelineId: string,
  ): string | undefined => {
    if (!isSharedBotWorkflowId(pipelineId)) return undefined;
    const schedules = pipelineSchedules(activities, pipelineId);
    if (schedules.length > 0)
      return schedules.every(isReviewHeld)
        ? REVIEW_HOLD_WORKFLOW_MESSAGE
        : undefined;
    return lookups.metadataOf(pipelineId).workflowPage === true
      ? undefined
      : REVIEW_HOLD_UNFINISHED_MESSAGE;
  };

  const heldWorkflowDelete = (
    activities: readonly ScheduleFactsActivity[],
    activity: ScheduleFactsActivity,
    keepPipeline: boolean,
    storedDocumentKind: (pipelineId: string) => StoredScheduleDocumentKind,
  ): HeldWorkflowDelete | undefined => {
    const pipelineId = scheduledUserPipelineId(activity);
    if (
      pipelineId === undefined ||
      !isReviewHeld(activity) ||
      !isSharedBotWorkflowId(pipelineId) ||
      activities.some(
        ({ id, action }) =>
          id !== activity.id &&
          member(action, 'type') === 'worktree_pipeline' &&
          member(action, 'pipelineId') === pipelineId &&
          (member(action, 'pipelineSource') ?? 'user') === 'user',
      )
    )
      return undefined;
    const kind = storedDocumentKind(pipelineId);
    if (kind === 'absent' || kind === 'unlisted') return undefined;
    const owns =
      lookups.metadataOf(pipelineId).ownerAutomationId === activity.id;
    return {
      pipelineId,
      way: owns && !keepPipeline ? 'with-workflow' : 'refuse',
    };
  };

  return {
    scheduledUserPipelineId,
    pipelineOwnerRecord,
    installedPipelineOwner,
    inheritedInstallOwner,
    scheduleInstallHolder,
    bundledPackageHolder,
    relatedScheduleHoldScope,
    pipelineSchedules,
    isSharedByOtherSchedules,
    reviewHeldWorkflowRefusal,
    heldWorkflowDelete,
  };
}
