import { createHash } from 'node:crypto';
import type {
  CanopyErrorPayload,
  CloudModelChoice,
  CloudModelPreflightResult,
  PipelineSchedule,
  PipelineScheduleCreateParams,
  PipelineScheduleDestination,
  PipelineScheduleTrigger,
  PipelineScheduleUpdateParams,
  PipelineScheduleWorkflowInput,
} from '@canopy/protocol/canopy-core';
import {
  buildSharedPipelineId,
  parseSharedPipelineLocalId,
} from '@canopy/protocol/pipelines';
import type {
  AutomationAction,
  AutomationCloudScheduleStub,
  AutomationTrigger,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type { PipelineShareInstallPin } from '@canopy/protocol/pipelines';
import {
  CLOUD_SCHEDULE_STUB_MESSAGE,
  CLOUD_SCHEDULE_UNKNOWN_LOCATION_MESSAGE,
  isCloudScheduleStub as isSharedCloudScheduleStub,
} from '@canopy/core-runtime/node/automation/manage-policy';
import { isRecord } from '../lib/type-guards';
import {
  withLocalDestination,
  type CloudSchedulePlace,
  type LocalSchedulePlace,
} from './cloud-schedule-destinations';

type PipelineAction = Extract<AutomationAction, { type: 'worktree_pipeline' }>;

const cloudRecords = new Map<string, PipelineSchedule>();

export function cloudScheduleRecordCache(): Map<string, PipelineSchedule> {
  return cloudRecords;
}

export function cachedCloudRecord(
  activity: ScheduledActivity,
): PipelineSchedule | undefined {
  const scheduleId = activity.cloudSchedule?.scheduleId;
  return isCloudScheduleStub(activity) && scheduleId !== undefined
    ? cloudRecords.get(scheduleId)
    : undefined;
}

export { firesLocally } from '@canopy/core-runtime/node/automation/occurrences';

export function isCloudScheduleStub(
  activity: Pick<ScheduledActivity, 'executionLocation' | 'cloudSchedule'>,
): activity is ScheduledActivity & {
  cloudSchedule: AutomationCloudScheduleStub;
} {
  return isSharedCloudScheduleStub(activity);
}

export function isPersistedCloudScheduleStub(
  value: unknown,
): value is AutomationCloudScheduleStub {
  return (
    isRecord(value) &&
    (value.scheduleId === undefined ||
      (typeof value.scheduleId === 'string' && value.scheduleId.length > 0)) &&
    typeof value.accountId === 'string' &&
    value.accountId.length > 0 &&
    typeof value.movedAt === 'string' &&
    typeof value.localEnabled === 'boolean' &&
    (value.moveBackKey === undefined ||
      (typeof value.moveBackKey === 'string' &&
        value.moveBackKey.length > 0)) &&
    (value.localDestination === undefined ||
      isLocalDestination(value.localDestination)) &&
    (value.enabling === undefined || value.enabling === true)
  );
}

function isOptionalId(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && value.length > 0);
}

function isLocalDestination(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const { target } = value;
  return (
    (target === undefined ||
      (isRecord(target) &&
        (target.kind === 'global' ||
          target.kind === 'project' ||
          target.kind === 'new_worktree' ||
          (target.kind === 'task' &&
            typeof target.taskId === 'string' &&
            target.taskId.length > 0)))) &&
    isOptionalId(value.workspaceId) &&
    isOptionalId(value.baseWorktreeId) &&
    isOptionalId(value.repoId)
  );
}

export function normalizePersistedLocation(
  value: Record<string, unknown>,
): void {
  if (
    value.executionLocation !== undefined &&
    typeof value.executionLocation !== 'string'
  )
    value.executionLocation = 'unknown';
  if (
    value.cloudSchedule !== undefined &&
    !isPersistedCloudScheduleStub(value.cloudSchedule)
  )
    delete value.cloudSchedule;
  delete value.cloudRecord;
}

export const CLOUD_SCHEDULE_MESSAGES = {
  stub: CLOUD_SCHEDULE_STUB_MESSAGE,
  notStub: "This schedule doesn't run in the cloud.",
  alreadyCloud: 'This schedule already runs in the cloud.',
  unknownLocation: CLOUD_SCHEDULE_UNKNOWN_LOCATION_MESSAGE,
  notPipeline: 'Only workflow schedules can run in the cloud.',
  noDestination:
    'Choose where this schedule runs before moving it to the cloud.',
  bundled: "Built-in workflows can't run in the cloud yet.",
  orchestrator: 'Orchestrator workflows stay on this computer.',
  bot: 'Bot workflows stay on this computer.',
  installed: 'Installed workflows stay on this computer for now.',
  agent: 'Schedules an agent wrote stay on this computer for now.',
  destinationChange:
    'Move this schedule back to this computer to change where it runs.',
  agentEdit:
    "An agent can't change a schedule that runs in the cloud yet. Change it on its Workflow page.",
  review: 'Review the shared workflow before moving this schedule.',
  running: 'This schedule is running. Move it after the run finishes.',
  signedOut: 'Log in to move schedules to the cloud.',
  otherAccount:
    'This schedule belongs to another cloud account. Log in to that account to change it.',
  workflowMissing: "Couldn't read this workflow to move it to the cloud.",
  pending:
    "Couldn't confirm the move with the cloud. The schedule is paused here until you move it again.",
  unreachable: "Couldn't reach the cloud. Nothing changed; try again.",
  guardUnavailable:
    "The cloud can't take schedules from this computer yet. Keep it on this computer for now.",
  sharedChanged:
    'This shared workflow changed since you reviewed it. Run it here once to review the change, then move the schedule.',
  sharedPackage:
    "Shared workflows that come with a package can't run on a cloud schedule yet.",
  models:
    "Some steps use models the cloud can't run. Choose a cloud model for each, then move the schedule.",
  modelsChanged:
    'This workflow or its model rules changed since you chose. Choose the cloud models again.',
  projectWorkflow:
    "Project workflows can't run on a cloud schedule yet. Keep this one on this computer.",
  modelsUnreachable:
    "Couldn't check this workflow's models with the cloud. The schedule is paused here until you move it again.",
  enabling:
    'This schedule is still moving to the cloud. Move it again to finish.',
} as const;

export class CloudScheduleRemoteError extends Error {
  constructor(readonly payload: CanopyErrorPayload | null) {
    super(payload?.message ?? 'The cloud could not be reached.');
  }

  get definite(): boolean {
    const kind = this.payload?.kind;
    return (
      kind === 'invalid_argument' ||
      kind === 'permission_denied' ||
      kind === 'failed_precondition' ||
      kind === 'capability_unavailable' ||
      kind === 'resource_exhausted' ||
      kind === 'unauthenticated' ||
      kind === 'conflict' ||
      kind === 'not_found' ||
      kind === 'already_exists'
    );
  }
}

export interface CloudScheduleRemote {
  accountId(): Promise<string | null>;
  create(
    params: Omit<PipelineScheduleCreateParams, '_meta'>,
  ): Promise<PipelineSchedule>;
  get(scheduleId: string): Promise<PipelineSchedule | null>;
  findBySourceRecord(sourceRecordId: string): Promise<PipelineSchedule | null>;
  list(): Promise<PipelineSchedule[]>;
  verifyWorkflowRevisions(
    sourcePipelineId: string,
    expected: ReadonlyMap<string, number>,
  ): Promise<boolean>;
  update(
    params: Omit<PipelineScheduleUpdateParams, '_meta'>,
  ): Promise<PipelineSchedule>;
  delete(
    scheduleId: string,
    idempotencyKey: string,
  ): Promise<PipelineSchedule | null>;
  singleFireGuard(): Promise<boolean>;
  places(): Promise<CloudSchedulePlace[]>;
  preflight(params: {
    readonly definitionId: string;
    readonly owner: string;
    readonly scheduleId: string;
  }): Promise<CloudModelPreflightResult>;
  saveModels(params: {
    readonly definitionId: string;
    readonly owner: string;
    readonly scheduleId: string;
    readonly definitionHash: string;
    readonly policyFingerprint: string;
    readonly choices: readonly CloudModelChoice[];
  }): Promise<CloudModelPreflightResult>;
}

export interface CloudScheduleHost {
  localPlace(action: PipelineAction): Promise<LocalSchedulePlace | null>;
  pinnedSharedDocument(
    remoteId: string,
    pin: PipelineShareInstallPin,
  ): Promise<string>;
}

export const UNAVAILABLE_CLOUD_SCHEDULE_HOST: CloudScheduleHost = {
  localPlace: () => Promise.resolve(null),
  pinnedSharedDocument: () => Promise.reject(unavailable()),
};

export const UNAVAILABLE_CLOUD_SCHEDULE_REMOTE: CloudScheduleRemote = {
  accountId: () => Promise.resolve(null),
  create: () => Promise.reject(unavailable()),
  get: () => Promise.reject(unavailable()),
  findBySourceRecord: () => Promise.reject(unavailable()),
  list: () => Promise.reject(unavailable()),
  verifyWorkflowRevisions: () => Promise.reject(unavailable()),
  update: () => Promise.reject(unavailable()),
  delete: () => Promise.reject(unavailable()),
  singleFireGuard: () => Promise.resolve(false),
  places: () => Promise.reject(unavailable()),
  preflight: () => Promise.reject(unavailable()),
  saveModels: () => Promise.reject(unavailable()),
};

function unavailable(): CloudScheduleRemoteError {
  return new CloudScheduleRemoteError({
    kind: 'capability_unavailable',
    message: "Cloud schedules aren't available.",
    retry: { kind: 'never' },
  });
}

export function cloudScheduleWorkflow(
  action: PipelineAction,
  readUserPipeline: (pipelineId: string) => string | null,
): PipelineScheduleWorkflowInput | { readonly refusal: string } {
  switch (action.pipelineSource) {
    case 'shared':
      return {
        kind: 'definition',
        source: 'shared',
        definitionId: action.sharedPipeline
          ? buildSharedPipelineId(
              action.sharedPipeline.serverId,
              action.sharedPipeline.remoteId,
            )
          : action.pipelineId,
      };
    case 'curated':
      return {
        kind: 'definition',
        source: 'curated',
        definitionId: action.pipelineId.startsWith('curated:')
          ? action.pipelineId
          : `curated:${action.pipelineId}`,
      };
    case 'project':
      return {
        kind: 'definition',
        source: 'project',
        definitionId: action.pipelineId,
      };
    case 'bundled':
      return { refusal: CLOUD_SCHEDULE_MESSAGES.bundled };
    case 'user':
    case undefined: {
      const document = readUserPipeline(action.pipelineId);
      if (document === null)
        return { refusal: CLOUD_SCHEDULE_MESSAGES.workflowMissing };
      return {
        kind: 'snapshot',
        document,
        contentHash: createHash('sha256')
          .update(document, 'utf8')
          .digest('hex'),
        packageDigest: null,
      };
    }
  }
}

export function cloudScheduleDestination(
  action: PipelineAction,
): PipelineScheduleDestination | null {
  const target = action.target;
  if (target === undefined) return null;
  switch (target.kind) {
    case 'global':
      return { kind: 'global' };
    case 'new_worktree':
      return action.workspaceId
        ? {
            kind: 'new_worktree',
            workspaceId: action.workspaceId,
            ...(action.baseWorktreeId
              ? { baseWorktreeId: action.baseWorktreeId }
              : {}),
            ...(action.repoId ? { repoId: action.repoId } : {}),
          }
        : null;
    case 'task':
      return action.workspaceId
        ? {
            kind: 'task',
            workspaceId: action.workspaceId,
            taskId: target.taskId,
          }
        : null;
    case 'project':
      return action.workspaceId
        ? {
            kind: 'project',
            workspaceId: action.workspaceId,
            ...(action.repoId ? { repoId: action.repoId } : {}),
          }
        : null;
  }
}

export function cloudScheduleTrigger(
  trigger: AutomationTrigger,
  timeZone: string,
): PipelineScheduleTrigger {
  return trigger.kind === 'cron'
    ? { kind: 'cron', expression: trigger.expression, timeZone }
    : {
        kind: 'one_time',
        runAt: new Date(trigger.runAt).toISOString(),
        timeZone,
      };
}

export function hostTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function localRecordFromCloud(
  stub: ScheduledActivity,
  record: PipelineSchedule | null,
  enabledWithoutRecord: boolean,
  options: { readonly restoreLocalDestination?: boolean } = {},
): ScheduledActivity {
  const local =
    options.restoreLocalDestination === true
      ? stub.cloudSchedule?.localDestination
      : undefined;
  const rest: ScheduledActivity = { ...stub };
  delete rest.executionLocation;
  delete rest.cloudSchedule;
  delete rest.cloudRecord;
  if (local !== undefined && rest.action.type === 'worktree_pipeline')
    rest.action = withLocalDestination(rest.action, local);
  if (record === null) return { ...rest, enabled: enabledWithoutRecord };
  const { action } = rest;
  const next: ScheduledActivity = {
    ...rest,
    executionContext: record.owner,
    name: record.name,
    enabled: record.enabled,
    schedule:
      record.trigger.kind === 'cron'
        ? {
            kind: 'cron',
            expression: record.trigger.expression,
            timezone: 'local',
          }
        : { kind: 'one_time', runAt: record.trigger.runAt, timezone: 'local' },
    action:
      action.type === 'worktree_pipeline'
        ? ((): PipelineAction => {
            const withValues = withWorkflow(
              { ...action, inputs: { ...record.inputs } },
              record.workflow,
            );
            return local === undefined
              ? withDestination(withValues, record.destination)
              : withValues;
          })()
        : action,
  };
  if (record.runCondition === null) delete next.ifCommand;
  else next.ifCommand = record.runCondition;
  return next;
}

function withWorkflow(
  action: PipelineAction,
  workflow: PipelineSchedule['workflow'],
): PipelineAction {
  if (workflow.kind === 'snapshot') return action;
  const current = cloudScheduleWorkflow(action, () => null);
  if (
    !('refusal' in current) &&
    current.kind === 'definition' &&
    current.source === workflow.source &&
    current.definitionId === workflow.definitionId
  )
    return action;
  const rest: PipelineAction = { ...action };
  delete rest.sharedPipeline;
  delete rest.projectPipelineFilename;
  if (workflow.source === 'shared') {
    const shared = parseSharedPipelineLocalId(workflow.definitionId);
    return {
      ...rest,
      pipelineSource: 'shared',
      pipelineId: workflow.definitionId,
      ...(shared === null
        ? {}
        : {
            sharedPipeline: {
              serverId: shared.serverId,
              remoteId: shared.remoteId,
            },
          }),
    };
  }
  return {
    ...rest,
    pipelineSource: workflow.source,
    pipelineId: workflow.definitionId,
  };
}

function withDestination(
  action: PipelineAction,
  destination: PipelineScheduleDestination,
): PipelineAction {
  const rest: PipelineAction = { ...action };
  delete rest.workspaceId;
  delete rest.baseWorktreeId;
  delete rest.repoId;
  switch (destination.kind) {
    case 'global':
      return { ...rest, target: { kind: 'global' } };
    case 'new_worktree':
      return {
        ...rest,
        target: { kind: 'new_worktree' },
        workspaceId: destination.workspaceId,
        ...(destination.baseWorktreeId
          ? { baseWorktreeId: destination.baseWorktreeId }
          : {}),
        ...(destination.repoId ? { repoId: destination.repoId } : {}),
      };
    case 'task':
      return {
        ...rest,
        target: { kind: 'task', taskId: destination.taskId },
        workspaceId: destination.workspaceId,
      };
    case 'project':
      return {
        ...rest,
        target: { kind: 'project' },
        workspaceId: destination.workspaceId,
        ...(destination.repoId ? { repoId: destination.repoId } : {}),
      };
  }
}

export function projectCloudScheduleStub(
  activity: ScheduledActivity,
  record: PipelineSchedule | undefined,
): ScheduledActivity {
  if (!isCloudScheduleStub(activity) || record === undefined) return activity;
  const shown = localRecordFromCloud(activity, record, false);
  return {
    ...shown,
    executionLocation: activity.executionLocation,
    cloudSchedule: activity.cloudSchedule,
    cloudRecord: record,
  };
}
