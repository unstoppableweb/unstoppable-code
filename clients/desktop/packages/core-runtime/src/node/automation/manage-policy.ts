import { isDeepStrictEqual } from 'node:util';
import { USAGE_RESUME_NOT_PENDING } from '@canopy/protocol/automations';
import {
  AUTOMATION_ENABLED_ERROR,
  AUTOMATION_NAME_ERROR,
  AUTOMATION_REQUEST_OBJECT_ERROR,
  SupportedScheduleCreateSchema,
  type AutomationManageNeedsDesktopReason,
  type RemoteScheduleAddedBy,
  type RemoteScheduleDeletes,
  type SupportedScheduleCreate,
} from '@canopy/protocol/automations/schedule-manage';
import { AUTOMATION_MANAGE_NOT_FOUND_MESSAGE } from '@canopy/protocol/canopy-core';
import {
  appendWorkflowProvenanceEvent,
  normalizeWorkflowProvenanceLog,
  PAIRED_DEVICE_AUTHOR,
  workflowProvenanceEvent,
  workflowProvenanceMaker,
  type WorkflowProvenanceAuthor,
  type WorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';
import { automationPipelineTargetError } from '@canopy/pipeline-interop/automation-target';
export { PIPELINE_TARGET_TASK_MISSING_ERROR } from '@canopy/pipeline-interop/automation-target';
import { validateAutomationTrigger } from '@canopy/pipeline-interop/cron-schedule';
import {
  isReviewHeld,
  REVIEW_HOLD_DELETE_MESSAGE,
  reviewHoldRunMessage,
  reviewHoldUpdateRefusal,
  SHARED_BOT_REVIEW_HOLD,
} from '../bots/share/review-hold';
import { isRecord } from '../type-guards';
import {
  firesLocally,
  nextRunForEnabledActivity,
  type OccurrenceRun,
} from './occurrences';
import { SCHEDULE_UNDO_UNFINISHED_MESSAGE } from './rollback-holds';
import type { StoredActivity } from './scheduler';
import { isPersonalContext, type ScheduleKindAnswer } from './supported-kind';
import {
  usesInputOnlyInRunScripts,
  type StoredScheduleDocumentKind,
  type WorkflowScheduleFacts,
} from './workflow-schedule-facts';

export const SHARED_PIPELINE_REVIEW_MESSAGE =
  'This workflow was updated, so take a look before it runs again.';

export const CLOUD_SCHEDULE_STUB_MESSAGE =
  'This schedule runs in the cloud. Change it where it runs.';

export const CLOUD_SCHEDULE_UNKNOWN_LOCATION_MESSAGE =
  "This schedule runs somewhere this version can't manage.";

export const ACTIVITY_RUNNING_DELETE_MESSAGE =
  'Activity is running. Disable it now and delete it after the run finishes.';

export const ACTIVITY_ALREADY_RUNNING_MESSAGE = 'Activity is already running.';

export const WORKFLOW_SCHEDULE_PROJECT_MISSING_MESSAGE =
  'Choose an accessible project in the workflow editor.';

export const WORKFLOW_SCHEDULE_CHAT_MISSING_MESSAGE =
  'Choose an existing chat in the workflow editor.';

export function isCloudScheduleStub(activity: {
  readonly executionLocation?: unknown;
  readonly cloudSchedule?: unknown;
}): boolean {
  return (
    activity.executionLocation === 'cloud' &&
    activity.cloudSchedule !== undefined
  );
}

export function locationRefusal(activity: {
  readonly executionLocation?: unknown;
  readonly cloudSchedule?: unknown;
}): { ok: false; error: string } {
  return {
    ok: false,
    error: isCloudScheduleStub(activity)
      ? CLOUD_SCHEDULE_STUB_MESSAGE
      : CLOUD_SCHEDULE_UNKNOWN_LOCATION_MESSAGE,
  };
}

export function nextActivityUpdateTime(updatedAt: string): string {
  const previous = Date.parse(updatedAt);
  const now = Date.now();
  return new Date(previous >= now ? previous + 1 : now).toISOString();
}

export function endCreditsHold(
  activity: {
    readonly id: string;
    creditsHold?: unknown;
    creditsHoldResetAt?: unknown;
  },
  runs: readonly { readonly activityId: string; readonly status: string }[],
): boolean {
  if (
    activity.creditsHold === undefined &&
    !runs.some(
      (entry) => entry.activityId === activity.id && entry.status === 'running',
    )
  )
    return false;
  delete activity.creditsHold;
  activity.creditsHoldResetAt = new Date().toISOString();
  return true;
}

export function scheduleAddedBy(
  log: WorkflowProvenanceLog | undefined,
): RemoteScheduleAddedBy | undefined {
  const maker = workflowProvenanceMaker(log);
  switch (maker?.kind) {
    case undefined:
    case 'system':
      return undefined;
    case 'person':
      return { kind: 'person' };
    case 'bot':
      return { kind: 'bot', botId: maker.botId };
    case 'agent':
    case 'workflow_assistant':
      return { kind: 'agent', projectId: maker.chat.projectId };
    case 'web_mcp':
      return { kind: 'agent' };
  }
}

export type ScheduleProvenanceTarget =
  | { readonly kind: 'global' }
  | { readonly kind: 'new_worktree' }
  | { readonly kind: 'task'; readonly taskId: string }
  | { readonly kind: 'project' };

export type SchedulePipelineSource =
  | 'bundled'
  | 'user'
  | 'project'
  | 'shared'
  | 'curated';

export interface ScheduleProvenanceAction {
  readonly type: string;
  readonly target?: ScheduleProvenanceTarget;
  readonly workspaceId?: string;
  readonly pipelineId?: string;
  readonly pipelineSource?: SchedulePipelineSource;
  readonly inputs?: Readonly<Record<string, string>>;
}

export interface ScheduleProvenanceActivity {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly action: ScheduleProvenanceAction;
  readonly schedule?: unknown;
  readonly ifCommand?: unknown;
  readonly dependencies?: unknown;
  readonly targetRequirement?: unknown;
  readonly targetRequirementCleared?: unknown;
  readonly installedFrom?: {
    readonly sourceKind?: 'shared' | 'public' | 'curated';
  };
  readonly agentAuthor?: unknown;
  readonly executionContext?: string;
  readonly publicInstallContext?: string;
  workflowProvenance?: WorkflowProvenanceLog;
}

export interface RemovedScheduleTarget {
  readonly target?: ScheduleProvenanceTarget;
  readonly workspaceId?: string;
  readonly pipelineId: string;
  readonly pipelineSource?: SchedulePipelineSource;
  readonly botId?: string;
  readonly chatId?: string;
}

export interface RemovedScheduleOwner {
  readonly executionContext?: string;
  readonly installedFrom?: 'shared' | 'public' | 'curated';
  readonly publicInstallContext?: string;
}

export interface RemovedScheduleHistory {
  readonly scheduleId: string;
  readonly log: WorkflowProvenanceLog;
  readonly target?: RemovedScheduleTarget;
  readonly owner?: RemovedScheduleOwner;
}

export const RETAINED_REMOVED_SCHEDULES = 50;

export function removedTarget(fields: {
  target: ScheduleProvenanceTarget | undefined;
  workspaceId: string | undefined;
  pipelineId: string;
  pipelineSource: SchedulePipelineSource | undefined;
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

function removedScheduleAccess(
  activity: ScheduleProvenanceActivity,
): Pick<RemovedScheduleHistory, 'target' | 'owner'> {
  const { action } = activity;
  if (action.type !== 'worktree_pipeline' || action.pipelineId === undefined)
    return {};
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
      ...(install !== undefined && {
        installedFrom: install.sourceKind ?? 'shared',
      }),
      ...(activity.publicInstallContext !== undefined && {
        publicInstallContext: activity.publicInstallContext,
      }),
    },
  };
}

export interface ScheduleProvenanceRecords<
  P extends ScheduleProvenanceActivity,
> {
  recordScheduleCreation(activity: P, author: WorkflowProvenanceAuthor): void;
  recordScheduleEdit(
    previous: P,
    next: P,
    author: WorkflowProvenanceAuthor,
    currentWorktreeReferences: (action: P['action']) => P['action'],
  ): void;
  archiveScheduleHistory(
    history: readonly RemovedScheduleHistory[] | undefined,
    schedules: readonly P[],
    author: WorkflowProvenanceAuthor,
    knownPipelineId?: string,
  ): RemovedScheduleHistory[];
}

export function scheduleProvenanceRecords<
  P extends ScheduleProvenanceActivity,
>(host: {
  readonly legacyAuthor: (activity: P) => WorkflowProvenanceAuthor | undefined;
  readonly facts: Pick<WorkflowScheduleFacts, 'scheduledUserPipelineId'>;
}): ScheduleProvenanceRecords<P> {
  const pipelineOf = (activity: P): string | undefined =>
    host.facts.scheduledUserPipelineId(activity);

  const created = (
    activity: P,
    author: WorkflowProvenanceAuthor,
    pipelineId = pipelineOf(activity),
  ): WorkflowProvenanceLog =>
    appendWorkflowProvenanceEvent(
      undefined,
      workflowProvenanceEvent('created', author, {
        at: activity.createdAt,
        pipelineId,
      }),
    );

  const previousLog = (
    activity: P,
    pipelineId = pipelineOf(activity),
  ): WorkflowProvenanceLog =>
    activity.workflowProvenance ??
    created(
      activity,
      host.legacyAuthor(activity) ?? {
        actor: { kind: 'system', reason: 'migration' },
        via: 'desktop',
      },
      pipelineId,
    );

  const scheduleSettings = (
    activity: P,
    currentWorktreeReferences: (action: P['action']) => P['action'],
  ): unknown[] => [
    currentWorktreeReferences(activity.action),
    activity.schedule,
    activity.ifCommand,
    activity.dependencies,
    activity.targetRequirement,
    activity.targetRequirementCleared,
    activity.installedFrom,
  ];

  return {
    recordScheduleCreation(activity, author) {
      activity.workflowProvenance = created(activity, author);
    },
    recordScheduleEdit(previous, next, author, currentWorktreeReferences) {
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
      const previousPipelineId = pipelineOf(previous);
      const pipelineId = pipelineOf(next);
      next.workflowProvenance = appendWorkflowProvenanceEvent(
        previousLog(previous),
        workflowProvenanceEvent(change, author, {
          at: next.updatedAt,
          pipelineId,
          previousPipelineId:
            previousPipelineId === pipelineId ? undefined : previousPipelineId,
        }),
      );
    },
    archiveScheduleHistory(history, schedules, author, knownPipelineId) {
      return [
        ...(history ?? []),
        ...schedules.map((activity) => ({
          scheduleId: activity.id,
          log: appendWorkflowProvenanceEvent(
            previousLog(activity, knownPipelineId),
            workflowProvenanceEvent('schedule_removed', author, {
              pipelineId: knownPipelineId ?? pipelineOf(activity),
            }),
          ),
          ...removedScheduleAccess(activity),
        })),
      ].slice(-RETAINED_REMOVED_SCHEDULES);
    },
  };
}

export type ScheduleManageRefusal =
  | { readonly kind: 'refuse'; readonly error: string }
  | {
      readonly kind: 'needsDesktop';
      readonly reason: AutomationManageNeedsDesktopReason;
    };

const refuse = (error: string): ScheduleManageRefusal => ({
  kind: 'refuse',
  error,
});
const needsDesktop = (
  reason: AutomationManageNeedsDesktopReason,
): ScheduleManageRefusal => ({ kind: 'needsDesktop', reason });

function member(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function targetKind(action: unknown): unknown {
  return member(member(action, 'target'), 'kind');
}

export type ScheduleManageFacts = Pick<
  WorkflowScheduleFacts,
  | 'scheduledUserPipelineId'
  | 'pipelineOwnerRecord'
  | 'isSharedByOtherSchedules'
  | 'reviewHeldWorkflowRefusal'
  | 'heldWorkflowDelete'
>;

export interface ScheduleTargetPorts {
  readonly pipelineContent: (pipelineId: string) => Promise<unknown>;
  readonly convertsToChatAction: (
    content: unknown,
    inputs: Readonly<Record<string, string>>,
  ) => boolean;
  readonly project: (
    projectId: string,
  ) => Promise<{ readonly cowork: boolean } | undefined>;
  readonly taskRefusal: (
    projectId: string,
    taskId: string,
  ) => Promise<string | null>;
  readonly taskChatIds: (
    projectId: string,
    taskId: string,
  ) => Promise<readonly string[]>;
}

async function destinationRefusal(
  pipelineId: string,
  inputs: Readonly<Record<string, string>>,
  ports: ScheduleTargetPorts,
): Promise<ScheduleManageRefusal | null> {
  const content = await ports.pipelineContent(pipelineId);
  if (content === null || content === undefined) return null;
  if (ports.convertsToChatAction(content, inputs))
    return needsDesktop('unsupported_request');
  const projectId = inputs.project_id;
  if (!projectId) return null;
  if (usesInputOnlyInRunScripts(content, 'project_id')) return null;
  const project = await ports.project(projectId);
  if (!project) return refuse(WORKFLOW_SCHEDULE_PROJECT_MISSING_MESSAGE);
  const taskId = inputs.task_id;
  if (!taskId) return null;
  const taskRefusal = await ports.taskRefusal(projectId, taskId);
  if (taskRefusal !== null) return refuse(taskRefusal);
  const chatId = inputs.chat_id;
  if (!chatId || project.cowork) return null;
  return (await ports.taskChatIds(projectId, taskId)).includes(chatId)
    ? null
    : refuse(WORKFLOW_SCHEDULE_CHAT_MISSING_MESSAGE);
}

async function targetRefusal(
  action: unknown,
  ports: Pick<ScheduleTargetPorts, 'taskRefusal'>,
): Promise<ScheduleManageRefusal | null> {
  if (targetKind(action) !== 'task') return null;
  const workspaceId = stringValue(member(action, 'workspaceId'));
  const taskId = stringValue(member(member(action, 'target'), 'taskId'));
  if (workspaceId === undefined || taskId === undefined)
    return needsDesktop('unreadable');
  const refusal = await ports.taskRefusal(workspaceId, taskId);
  return refusal === null ? null : refuse(refusal);
}

function createCandidate(
  request: SupportedScheduleCreate,
  id: string,
  now: Date,
): StoredActivity {
  const timestamp = now.toISOString();
  return {
    version: 1,
    id,
    name: request.name.trim(),
    enabled: request.enabled !== false,
    schedule: structuredClone(request.schedule),
    action: structuredClone(request.action),
    createdAt: timestamp,
    updatedAt: timestamp,
    failureCount: 0,
    ...(request.action.target.kind === 'global' && {
      executionContext: 'personal',
    }),
  };
}

export interface ScheduleCreatePorts extends ScheduleTargetPorts {
  readonly activities: readonly StoredActivity[];
  readonly facts: ScheduleManageFacts;
  readonly recordKind: (
    candidate: StoredActivity,
  ) => Promise<ScheduleKindAnswer>;
}

export async function createRefusal(
  request: unknown,
  ports: ScheduleCreatePorts,
): Promise<ScheduleManageRefusal | null> {
  if (!isRecord(request)) return refuse(AUTOMATION_REQUEST_OBJECT_ERROR);
  if (typeof request.name !== 'string' || request.name.trim().length === 0)
    return refuse(AUTOMATION_NAME_ERROR);
  if (request.enabled !== undefined && typeof request.enabled !== 'boolean')
    return refuse(AUTOMATION_ENABLED_ERROR);
  const triggerError = validateAutomationTrigger(request.schedule);
  if (triggerError !== null) return refuse(triggerError);
  const { action } = request;
  if (isRecord(action) && action.type === 'worktree_pipeline') {
    const targetError = automationPipelineTargetError(action);
    if (targetError !== null) return refuse(targetError);
  }
  const parsed = SupportedScheduleCreateSchema.safeParse(request);
  if (!parsed.success) return needsDesktop('unsupported_request');
  const supported = parsed.data;
  const { pipelineId } = supported.action;
  const held = ports.facts.reviewHeldWorkflowRefusal(
    ports.activities,
    pipelineId,
  );
  if (held !== undefined) return refuse(held);
  const destination = await destinationRefusal(
    pipelineId,
    supported.action.inputs ?? {},
    ports,
  );
  if (destination !== null) return destination;
  const target = await targetRefusal(supported.action, ports);
  if (target !== null) return target;
  const kind = await ports.recordKind(
    createCandidate(supported, 'candidate', new Date()),
  );
  if (!kind.supported) return needsDesktop(kind.reason);
  if (
    ports.facts.pipelineOwnerRecord(ports.activities, pipelineId) !== undefined
  )
    return needsDesktop('owned_workflow');
  return null;
}

function reviewHoldView(activity: StoredActivity): {
  readonly reviewHold?: string;
  readonly updatedAt: string;
  readonly sharedBotImport?: object;
  readonly action: { readonly type: string };
} {
  const { reviewHold, sharedBotImport } = activity;
  return {
    ...(reviewHold !== undefined && {
      reviewHold:
        typeof reviewHold === 'string' ? reviewHold : SHARED_BOT_REVIEW_HOLD,
    }),
    updatedAt: stringValue(activity.updatedAt) ?? '',
    ...(isRecord(sharedBotImport) && { sharedBotImport }),
    action: { type: stringValue(member(activity.action, 'type')) ?? '' },
  };
}

export async function setEnabledRefusal(
  activity: StoredActivity,
  enabled: boolean,
  kind: ScheduleKindAnswer,
  ports: Pick<ScheduleTargetPorts, 'taskRefusal'>,
): Promise<ScheduleManageRefusal | null> {
  const held = reviewHoldUpdateRefusal(
    reviewHoldView(activity),
    { enabled },
    false,
    () => null,
  );
  if (held !== null) return refuse(held);
  if (!firesLocally({ executionLocation: activity.executionLocation }))
    return refuse(
      locationRefusal({
        executionLocation: activity.executionLocation,
        cloudSchedule: activity.cloudSchedule,
      }).error,
    );
  if (enabled) {
    const target = await targetRefusal(activity.action, ports);
    if (target !== null) return target;
  }
  if (!kind.supported) return needsDesktop(kind.reason);
  if (
    enabled &&
    targetKind(activity.action) === 'global' &&
    activity.executionContext !== undefined &&
    !isPersonalContext(activity.executionContext)
  )
    return needsDesktop('organization');
  return null;
}

export interface ScheduleRunNowFacts {
  readonly kind: ScheduleKindAnswer;
  readonly metadataUnreadable: boolean;
  readonly rollbackHeld: boolean;
  readonly running: boolean;
}

export function runNowRefusal(
  activity: StoredActivity,
  facts: ScheduleRunNowFacts,
): ScheduleManageRefusal | null {
  if (!firesLocally({ executionLocation: activity.executionLocation }))
    return refuse(
      locationRefusal({
        executionLocation: activity.executionLocation,
        cloudSchedule: activity.cloudSchedule,
      }).error,
    );
  if (activity.sharedPipelineReview)
    return refuse(SHARED_PIPELINE_REVIEW_MESSAGE);
  if (isReviewHeld({ reviewHold: activity.reviewHold }))
    return refuse(reviewHoldRunMessage(reviewHoldView(activity)));
  if (facts.metadataUnreadable) return needsDesktop('unreadable');
  if (facts.rollbackHeld) return refuse(SCHEDULE_UNDO_UNFINISHED_MESSAGE);
  if (facts.running) return refuse(ACTIVITY_ALREADY_RUNNING_MESSAGE);
  if (!facts.kind.supported) return needsDesktop(facts.kind.reason);
  return null;
}

export interface ScheduleDeleteRequest {
  readonly id: string;
  readonly pendingUsageLimitResumeOnly?: boolean;
  readonly keepPipeline?: boolean;
  readonly workflow?: boolean;
}

export interface ScheduleDeletePorts {
  readonly activities: readonly StoredActivity[];
  readonly facts: ScheduleManageFacts;
  readonly isRunning: (activityId: string) => boolean;
  readonly storedDocumentKind: (
    pipelineId: string,
  ) => StoredScheduleDocumentKind;
  readonly recordKind: (
    activity: StoredActivity,
  ) => Promise<ScheduleKindAnswer>;
}

export async function deleteRefusal(
  request: ScheduleDeleteRequest,
  ports: ScheduleDeletePorts,
): Promise<ScheduleManageRefusal | null> {
  const requested = ports.activities.find(({ id }) => id === request.id);
  if (request.pendingUsageLimitResumeOnly === true) {
    const action = requested?.action;
    if (
      requested === undefined ||
      member(action, 'type') !== 'worktree_session_prompt' ||
      member(action, 'purpose') !== 'usage_limit_resume' ||
      member(requested.schedule, 'kind') !== 'one_time' ||
      ports.isRunning(request.id)
    )
      return refuse(USAGE_RESUME_NOT_PENDING);
    return needsDesktop('not_user_workflow');
  }
  if (
    request.workflow === true &&
    requested !== undefined &&
    ports.facts.scheduledUserPipelineId({ action: requested.action }) !==
      undefined
  )
    return needsDesktop('workflow_page');
  const held =
    requested === undefined
      ? undefined
      : ports.facts.heldWorkflowDelete(
          ports.activities,
          requested,
          request.keepPipeline === true,
          ports.storedDocumentKind,
        );
  if (held?.way === 'refuse') return refuse(REVIEW_HOLD_DELETE_MESSAGE);
  if (held !== undefined) return needsDesktop('workflow_page');
  if (ports.isRunning(request.id))
    return refuse(ACTIVITY_RUNNING_DELETE_MESSAGE);
  if (requested === undefined)
    return refuse(AUTOMATION_MANAGE_NOT_FOUND_MESSAGE);
  const kind = await ports.recordKind(requested);
  if (!kind.supported) return needsDesktop(kind.reason);
  const pipelineId = ports.facts.scheduledUserPipelineId({
    action: requested.action,
  });
  if (pipelineId === undefined) return null;
  if (
    member(requested.action, 'pipelineSource') === 'user' &&
    ports.facts.pipelineOwnerRecord(ports.activities, pipelineId)?.id ===
      requested.id
  )
    return needsDesktop('owned_workflow');
  if (
    request.keepPipeline === true &&
    !ports.facts.isSharedByOtherSchedules(
      ports.activities,
      requested,
      pipelineId,
    )
  )
    return needsDesktop('workflow_page');
  return null;
}

export function scheduleDeletesOver({
  activities,
  facts,
  storedDocumentKind,
}: Pick<ScheduleDeletePorts, 'activities' | 'facts' | 'storedDocumentKind'>): (
  activity: StoredActivity,
) => RemoteScheduleDeletes {
  let byWorkflow: ReadonlyMap<string, readonly StoredActivity[]> | undefined;
  const schedulesOf = (pipelineId: string): readonly StoredActivity[] => {
    if (byWorkflow === undefined) {
      const grouped = new Map<string, StoredActivity[]>();
      for (const activity of activities) {
        const id = facts.scheduledUserPipelineId({ action: activity.action });
        if (id === undefined) continue;
        const group = grouped.get(id);
        if (group === undefined) grouped.set(id, [activity]);
        else group.push(activity);
      }
      byWorkflow = grouped;
    }
    return byWorkflow.get(pipelineId) ?? [];
  };
  const removesOwnWorkflow = (activity: StoredActivity): boolean => {
    if (member(activity.action, 'pipelineSource') !== 'user') return false;
    const pipelineId = facts.scheduledUserPipelineId({
      action: activity.action,
    });
    return (
      pipelineId !== undefined &&
      facts.pipelineOwnerRecord([activity], pipelineId) !== undefined &&
      !facts.isSharedByOtherSchedules(
        schedulesOf(pipelineId),
        activity,
        pipelineId,
      )
    );
  };
  return (activity) =>
    removesOwnWorkflow(activity) ||
    facts.heldWorkflowDelete(activities, activity, false, storedDocumentKind)
      ?.way === 'with-workflow'
      ? 'schedule_and_workflow'
      : 'schedule';
}

export const REMOTE_SCHEDULE_AUTHOR: WorkflowProvenanceAuthor =
  PAIRED_DEVICE_AUTHOR;

function provenanceView(
  activity: StoredActivity,
): ScheduleProvenanceActivity | null {
  const { action } = activity;
  const name = stringValue(activity.name);
  const createdAt = stringValue(activity.createdAt);
  const updatedAt = stringValue(activity.updatedAt);
  const type = stringValue(member(action, 'type'));
  if (
    name === undefined ||
    createdAt === undefined ||
    updatedAt === undefined ||
    type === undefined ||
    typeof activity.enabled !== 'boolean'
  )
    return null;
  const log =
    activity.workflowProvenance === undefined
      ? undefined
      : normalizeWorkflowProvenanceLog(activity.workflowProvenance);
  if (activity.workflowProvenance !== undefined && log === undefined)
    return null;
  const kind = targetKind(action);
  const taskId = stringValue(member(member(action, 'target'), 'taskId'));
  const workspaceId = stringValue(member(action, 'workspaceId'));
  const pipelineId = stringValue(member(action, 'pipelineId'));
  const inputs = member(action, 'inputs');
  const executionContext = stringValue(activity.executionContext);
  return {
    id: activity.id,
    name,
    enabled: activity.enabled,
    createdAt,
    updatedAt,
    action: {
      type,
      ...(kind === 'global' && { target: { kind: 'global' } }),
      ...(kind === 'task' &&
        taskId !== undefined && { target: { kind: 'task', taskId } }),
      ...(workspaceId !== undefined && { workspaceId }),
      ...(pipelineId !== undefined && { pipelineId }),
      ...(member(action, 'pipelineSource') === 'user' && {
        pipelineSource: 'user',
      }),
      ...(isRecord(inputs) && {
        inputs: Object.fromEntries(
          Object.entries(inputs).flatMap(([key, value]) =>
            typeof value === 'string' ? [[key, value]] : [],
          ),
        ),
      }),
    },
    schedule: activity.schedule,
    ...(executionContext !== undefined && { executionContext }),
    ...(log !== undefined && { workflowProvenance: log }),
  };
}

export interface ScheduleWriteHost {
  readonly provenance: ScheduleProvenanceRecords<ScheduleProvenanceActivity>;
  readonly runs: readonly OccurrenceRun[];
}

function occurrenceOf(
  activity: StoredActivity,
): Parameters<typeof nextRunForEnabledActivity>[0] | null {
  const kind = member(activity.schedule, 'kind');
  if (typeof kind !== 'string') return null;
  return {
    id: activity.id,
    enabled: activity.enabled === true,
    executionLocation: activity.executionLocation,
    sharedPipelineReview: activity.sharedPipelineReview,
    lastScheduledFor: stringValue(activity.lastScheduledFor),
    nextRunAt: stringValue(activity.nextRunAt),
    schedule: {
      kind,
      expression: member(activity.schedule, 'expression'),
      runAt: member(activity.schedule, 'runAt'),
    },
  };
}

function withNextRun(
  record: StoredActivity,
  runs: readonly OccurrenceRun[],
  now: Date,
): void {
  const occurrence = occurrenceOf(record);
  const next =
    occurrence === null
      ? undefined
      : nextRunForEnabledActivity(occurrence, runs, now, {
          preserveExistingCronNextRun: false,
        });
  if (next === undefined || record.enabled !== true) delete record.nextRunAt;
  else record.nextRunAt = next;
}

export function applyCreate(
  request: SupportedScheduleCreate,
  id: string,
  host: ScheduleWriteHost & {
    readonly createdByAccountId: string;
    readonly createdByDeviceId: string;
  },
  now: Date = new Date(),
): StoredActivity {
  const record: StoredActivity = {
    ...createCandidate(request, id, now),
    createdByAccountId: host.createdByAccountId,
    createdByDeviceId: host.createdByDeviceId,
  };
  const view = provenanceView(record);
  if (view !== null) {
    host.provenance.recordScheduleCreation(view, REMOTE_SCHEDULE_AUTHOR);
    record.workflowProvenance = view.workflowProvenance;
  }
  withNextRun(record, host.runs, now);
  return record;
}

export function applySetEnabled(
  stored: StoredActivity,
  enabled: boolean,
  host: ScheduleWriteHost,
  now: Date = new Date(),
): StoredActivity | null {
  const previous = provenanceView(stored);
  if (previous === null) return null;
  const record: StoredActivity = structuredClone(stored);
  if (targetKind(record.action) === 'global')
    record.executionContext ??= 'personal';
  endCreditsHold(record, host.runs);
  record.enabled = enabled;
  if (enabled) delete record.disabledReason;
  const updatedAt = nextActivityUpdateTime(previous.updatedAt);
  record.updatedAt = updatedAt;
  const next: ScheduleProvenanceActivity = { ...previous, enabled, updatedAt };
  host.provenance.recordScheduleEdit(
    previous,
    next,
    REMOTE_SCHEDULE_AUTHOR,
    (action) => action,
  );
  if (next.workflowProvenance !== undefined)
    record.workflowProvenance = next.workflowProvenance;
  withNextRun(record, host.runs, now);
  return record;
}

export function applyDelete(
  state: {
    readonly activities: readonly StoredActivity[];
    readonly recentRuns: readonly OccurrenceRun[];
    readonly removedScheduleHistory?: readonly RemovedScheduleHistory[];
  },
  id: string,
  host: Pick<ScheduleWriteHost, 'provenance'>,
): {
  activities: StoredActivity[];
  recentRuns: OccurrenceRun[];
  removedScheduleHistory: RemovedScheduleHistory[];
} | null {
  const removed = state.activities.find((activity) => activity.id === id);
  const view = removed === undefined ? null : provenanceView(removed);
  if (view === null) return null;
  return {
    activities: state.activities.filter((activity) => activity.id !== id),
    recentRuns: state.recentRuns.filter((run) => run.activityId !== id),
    removedScheduleHistory: host.provenance.archiveScheduleHistory(
      state.removedScheduleHistory,
      [view],
      REMOTE_SCHEDULE_AUTHOR,
    ),
  };
}
