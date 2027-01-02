import {
  automationRunHoldsActivity,
  isUsageResumeCheck,
  usageWaitIsCurrent,
  type DaemonScheduleUnsupportedReason,
} from '@canopy/protocol/automations';
import { creditsHoldIsCurrent } from '@canopy/protocol/automations/credits-hold';
import type { CoreAutomationRunRecord } from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import { isSharedBotWorkflowId } from '../bots/share/review-hold';
import { isRecord } from '../type-guards';
import {
  advanceOccurrence,
  computeNextAfterScheduledWindow,
  firesLocally,
  hasRunForOccurrence,
  liveNonDaemonPeers,
  nextRunForEnabledActivity,
  scheduledRunId,
  sharedReviewPass,
  type OccurrenceRun,
  type ScheduleCustodyPeer,
} from './occurrences';
import type { StoredActivity } from './scheduler';

export interface ScheduleKindCapabilities {
  readonly modelSteps: boolean;
  readonly hostSteps: boolean;
  readonly agentTools: boolean;
  readonly nodeSteps: boolean;
  readonly chatKinds: boolean;
  readonly childWorkflows: boolean;
  readonly conditions: boolean;
}

export const C0_SCHEDULE_CAPABILITIES: ScheduleKindCapabilities = {
  modelSteps: false,
  hostSteps: false,
  agentTools: false,
  nodeSteps: false,
  chatKinds: false,
  childWorkflows: false,
  conditions: false,
};

export type ScheduleStepsReason = Extract<
  DaemonScheduleUnsupportedReason,
  | 'model_steps'
  | 'host_steps'
  | 'tool_steps'
  | 'child_workflow'
  | 'node_runtime'
  | 'bundled_action'
>;

export interface ScheduleDefinitionFacts {
  readonly userOwned: boolean;
  readonly runEvent: 'dispatch' | 'other';
  readonly admits: {
    readonly global: boolean;
    readonly worktree: boolean;
    readonly directory: boolean;
  };
  readonly steps:
    | {
        readonly eligible: true;
        readonly needsNode: boolean;
        readonly hostSteps?: true;
        readonly agentSteps?: true;
        readonly childWorkflows?: true;
      }
    | { readonly eligible: false; readonly reason: ScheduleStepsReason };
}

export interface ScheduleRecordFacts {
  readonly definition: ScheduleDefinitionFacts | 'absent' | 'unreadable';
  readonly metadata:
    | Readonly<Record<string, unknown>>
    | 'unreadable'
    | undefined;
  readonly assets: boolean;
  readonly installReceipt: boolean;
  readonly task:
    | undefined
    | 'standalone'
    | 'missing'
    | 'unresolved'
    | {
        readonly personalOwner: boolean;
        readonly directory: boolean;
      };
  readonly installHolder: boolean;
}

export type ScheduleKindAnswer =
  | { readonly supported: true }
  | {
      readonly supported: false;
      readonly reason: DaemonScheduleUnsupportedReason;
    };

export type ScheduleDueKind =
  | { readonly due: false }
  | {
      readonly due: true;
      readonly scheduledFor: string;
      readonly kind: ScheduleKindAnswer;
    };

export type ScheduleWorkflowTarget =
  | { readonly kind: 'global' }
  | {
      readonly kind: 'task';
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly selectsCheckout: boolean;
    };

export interface ScheduleWorkflowRecord {
  readonly name: string;
  readonly pipelineId: string;
  readonly condition?: string;
  readonly inputs?: Readonly<Record<string, string>>;
  readonly target: ScheduleWorkflowTarget;
}

export type ScheduleWorkflowRecordAnswer =
  | { readonly supported: true; readonly record: ScheduleWorkflowRecord }
  | {
      readonly supported: false;
      readonly reason: DaemonScheduleUnsupportedReason;
    };

const HELD_ACTIVITY_FIELDS: readonly (readonly [
  string,
  DaemonScheduleUnsupportedReason,
])[] = [
  ['agentAuthor', 'agent'],
  ['agentScheduledSend', 'agent'],
  ['markerWritePending', 'agent'],
  ['cloudSchedule', 'not_local'],
  ['installedFrom', 'shared'],
  ['publicInstallContext', 'shared'],
  ['artifactRepublish', 'shared'],
  ['sharedBotImport', 'bot'],
  ['targetRequirement', 'project_target'],
];

const AGENT_METADATA_FIELDS = [
  'agentAuthor',
  'nativeGrant',
  'agentHidden',
  'markerWritePending',
] as const;

function member(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

export function isPersonalContext(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    parseWorkspaceContext(value)?.kind === 'personal'
  );
}

export function isSafeSegment(value: string): boolean {
  return (
    value !== '' && value !== '.' && value !== '..' && !/[/\\\0]/.test(value)
  );
}

function stringRecord(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const values: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') return null;
    values[key] = entry;
  }
  return values;
}

function timed({ schedule }: StoredActivity): boolean {
  const kind = member(schedule, 'kind');
  const timezone = member(schedule, 'timezone');
  return (
    (kind === 'cron'
      ? nonEmpty(member(schedule, 'expression'))
      : kind === 'one_time' && nonEmpty(member(schedule, 'runAt'))) &&
    (timezone === undefined || timezone === 'local')
  );
}

export function scheduleWorkflowRecord(
  activity: StoredActivity,
  { conditions }: Pick<ScheduleKindCapabilities, 'conditions'>,
): ScheduleWorkflowRecordAnswer {
  const refuse = (
    reason: DaemonScheduleUnsupportedReason,
  ): ScheduleWorkflowRecordAnswer => ({ supported: false, reason });
  if (!firesLocally({ executionLocation: activity.executionLocation }))
    return refuse('not_local');
  if (!timed(activity)) return refuse('not_timed');
  for (const [field, reason] of HELD_ACTIVITY_FIELDS)
    if (activity[field] !== undefined) return refuse(reason);
  const { action } = activity;
  const pipelineId = member(action, 'pipelineId');
  if (
    member(action, 'type') !== 'worktree_pipeline' ||
    member(action, 'pipelineSource') !== 'user' ||
    !nonEmpty(pipelineId) ||
    !isSafeSegment(pipelineId) ||
    pipelineId.trim() !== pipelineId
  )
    return refuse('not_user_workflow');
  if (pipelineId.startsWith('project--')) return refuse('provenance');
  if (isSharedBotWorkflowId(pipelineId)) return refuse('bot');
  if (member(action, 'sharedPipeline') !== undefined) return refuse('shared');
  if (member(action, 'modelConfig') !== undefined) return refuse('model_steps');
  const { ifCommand } = activity;
  const condition =
    typeof ifCommand === 'string' && ifCommand.trim() === ''
      ? undefined
      : ifCommand;
  if (condition !== undefined && !(conditions && typeof condition === 'string'))
    return refuse('if_command');
  if (
    activity.executionContext !== undefined &&
    !isPersonalContext(activity.executionContext)
  )
    return refuse('organization');
  const rawInputs = member(action, 'inputs');
  const inputs = rawInputs === undefined ? undefined : stringRecord(rawInputs);
  if (inputs === null) return refuse('unreadable');
  const target = member(action, 'target');
  const workspaceId = member(action, 'workspaceId');
  const taskId = member(target, 'taskId');
  const repoId = member(action, 'repoId');
  if (typeof workspaceId === 'string' && isBotProjectId(workspaceId))
    return refuse('bot');
  let resolved: ScheduleWorkflowTarget;
  if (member(target, 'kind') === 'global' && repoId === undefined)
    resolved = { kind: 'global' };
  else if (
    member(target, 'kind') === 'task' &&
    nonEmpty(workspaceId) &&
    nonEmpty(taskId) &&
    (repoId === undefined || repoId === WORKSPACE_ROOT_REPO_ID)
  )
    resolved = {
      kind: 'task',
      workspaceId,
      worktreeId: taskId,
      selectsCheckout:
        repoId !== undefined || member(action, 'baseWorktreeId') !== undefined,
    };
  else return refuse('project_target');
  return {
    supported: true,
    record: {
      name: typeof activity.name === 'string' ? activity.name : activity.id,
      pipelineId,
      ...(condition !== undefined && { condition }),
      ...(inputs && { inputs }),
      target: resolved,
    },
  };
}

function factsKind(
  record: ScheduleWorkflowRecord,
  facts: ScheduleRecordFacts,
  capabilities: ScheduleKindCapabilities,
): ScheduleKindAnswer {
  const refuse = (
    reason: DaemonScheduleUnsupportedReason,
  ): ScheduleKindAnswer => ({ supported: false, reason });
  const { definition, metadata } = facts;
  if (metadata === 'unreadable') return refuse('unreadable');
  if (metadata !== undefined) {
    if (AGENT_METADATA_FIELDS.some((field) => metadata[field] !== undefined))
      return refuse('agent');
    if (metadata.owner !== undefined && !isPersonalContext(metadata.owner))
      return refuse('organization');
  }
  if (definition === 'unreadable') return refuse('unreadable');
  if (definition === 'absent' || !definition.userOwned)
    return refuse('not_user_workflow');
  if (definition.runEvent !== 'dispatch') return refuse('trigger');
  if (
    !(record.target.kind === 'global'
      ? definition.admits.global
      : definition.admits.worktree)
  )
    return refuse('scope');
  if (facts.installHolder) return refuse('install_holder');
  if (facts.assets) return refuse('assets');
  if (facts.installReceipt) return refuse('shared');
  if (record.target.kind === 'task') {
    const { task } = facts;
    if (task === 'standalone') return refuse('project_target');
    if (task === undefined || task === 'unresolved' || task === 'missing')
      return refuse('unreadable');
    if (!task.personalOwner) return refuse('organization');
    if (task.directory) {
      if (record.target.selectsCheckout) return refuse('project_target');
      if (!definition.admits.directory) return refuse('scope');
    }
  }
  if (!definition.steps.eligible) return refuse(definition.steps.reason);
  if (definition.steps.needsNode && !capabilities.nodeSteps)
    return refuse('node_runtime');
  return { supported: true };
}

export const SCHEDULE_FACT_ORDER = [
  'metadata',
  'definition',
  'installHolder',
  'assets',
  'installReceipt',
  'task',
  'steps',
] as const;

export function unreadScheduleFacts(
  target: ScheduleWorkflowTarget['kind'] | undefined,
): ScheduleRecordFacts {
  return {
    definition: 'unreadable',
    metadata: 'unreadable',
    assets: true,
    installReceipt: true,
    task: target === 'task' ? 'unresolved' : undefined,
    installHolder: true,
  };
}

export function scheduleFactsRefuse(
  record: ScheduleWorkflowRecord,
  read: Partial<ScheduleRecordFacts>,
  capabilities: ScheduleKindCapabilities,
): boolean {
  return !factsKind(
    record,
    {
      definition: {
        userOwned: true,
        runEvent: 'dispatch',
        admits: { global: true, worktree: true, directory: true },
        steps: { eligible: true, needsNode: false },
      },
      metadata: undefined,
      assets: false,
      installReceipt: false,
      task:
        record.target.kind === 'task'
          ? { personalOwner: true, directory: false }
          : undefined,
      installHolder: false,
      ...read,
    },
    capabilities,
  ).supported;
}

export function scheduleRecordKind(
  activity: StoredActivity,
  facts: ScheduleRecordFacts,
  capabilities: ScheduleKindCapabilities,
): ScheduleKindAnswer {
  const record = scheduleWorkflowRecord(activity, capabilities);
  return record.supported
    ? factsKind(record.record, facts, capabilities)
    : record;
}

function enabledOccurrence(
  activity: StoredActivity,
): Parameters<typeof nextRunForEnabledActivity>[0] | null {
  const { schedule } = activity;
  const kind = member(schedule, 'kind');
  if (typeof kind !== 'string') return null;
  return {
    id: activity.id,
    enabled: activity.enabled === true,
    executionLocation: activity.executionLocation,
    sharedPipelineReview: activity.sharedPipelineReview,
    lastScheduledFor:
      typeof activity.lastScheduledFor === 'string'
        ? activity.lastScheduledFor
        : undefined,
    nextRunAt:
      typeof activity.nextRunAt === 'string' ? activity.nextRunAt : undefined,
    schedule: {
      kind,
      expression: member(schedule, 'expression'),
      runAt: member(schedule, 'runAt'),
    },
  };
}

export function scheduleNextRun(
  activity: StoredActivity,
  runs: readonly OccurrenceRun[],
  now: Date,
): string | undefined {
  const occurrence = enabledOccurrence(activity);
  return occurrence
    ? nextRunForEnabledActivity(occurrence, runs, now)
    : undefined;
}

export function scheduleDueKind(
  activity: StoredActivity,
  runs: readonly OccurrenceRun[],
  facts: ScheduleRecordFacts,
  capabilities: ScheduleKindCapabilities,
  now: Date,
): ScheduleDueKind {
  const scheduledFor = scheduleNextRun(activity, runs, now);
  if (scheduledFor === undefined || Date.parse(scheduledFor) > now.getTime())
    return { due: false };
  const kind = scheduleRecordKind(activity, facts, capabilities);
  if (
    kind.supported &&
    member(activity.schedule, 'kind') === 'one_time' &&
    member(activity.schedule, 'runAt') !== scheduledFor
  )
    return {
      due: true,
      scheduledFor,
      kind: { supported: false, reason: 'not_timed' },
    };
  return { due: true, scheduledFor, kind };
}

export function scheduleStepsReason(refusal: string): ScheduleStepsReason {
  switch (refusal) {
    case 'host_step':
    case 'host_paths':
    case 'host_inputs':
      return 'host_steps';
    case 'child_pipeline':
      return 'child_workflow';
    case 'tsx_runtime':
    case 'unknown_runtime':
      return 'node_runtime';
    case 'dynamic_action':
    case 'unresolved_action':
    case 'too_deep':
      return 'bundled_action';
    default:
      return 'model_steps';
  }
}

export interface DetachedDueInputs {
  readonly peers: readonly ScheduleCustodyPeer[] | null;
  readonly rollbackHeld: (activity: StoredActivity) => boolean;
  readonly openInstalls: ReadonlySet<string> | null;
  readonly turn: (run: CoreAutomationRunRecord) => 'ended' | 'live' | 'unknown';
  readonly detachedSince: number;
}

export type DetachedDueOutcome =
  | { readonly kind: 'not_due'; readonly patch?: StoredActivity }
  | { readonly kind: 'hold' }
  | { readonly kind: 'pass'; readonly patch: StoredActivity }
  | {
      readonly kind: 'end';
      readonly runs: readonly CoreAutomationRunRecord[];
    }
  | {
      readonly kind: 'run';
      readonly scheduledFor: string;
      readonly due: StoredActivity;
      readonly advanced: StoredActivity;
    };

function usageWait(
  activity: StoredActivity,
): { readonly scheduledFor: string } | undefined {
  const scheduledFor = member(activity.usageLimitWait, 'scheduledFor');
  return typeof scheduledFor === 'string' ? { scheduledFor } : undefined;
}

function usageWaitHolds(activity: StoredActivity): boolean {
  const wait = usageWait(activity);
  return usageWaitIsCurrent({
    enabled: activity.enabled === true,
    ...(typeof activity.nextRunAt === 'string' && {
      nextRunAt: activity.nextRunAt,
    }),
    ...(wait && { usageLimitWait: wait }),
  });
}

const CHAT_ACTION_TYPES: ReadonlySet<unknown> = new Set([
  'worktree_prompt',
  'standalone_prompt',
  'app_advisor_prompt',
  'worktree_session_prompt',
]);

export function detachedChatDispatchHolds(activity: StoredActivity): boolean {
  return (
    activity.reviewHold !== undefined ||
    CHAT_ACTION_TYPES.has(member(activity.action, 'type'))
  );
}

type DetachedDueStage =
  | { readonly kind: 'not_due'; readonly patch?: StoredActivity }
  | {
      readonly kind: 'due';
      readonly occurrence: NonNullable<ReturnType<typeof enabledOccurrence>>;
      readonly scheduledFor: string;
      readonly due: StoredActivity;
    };

function detachedDueStage(
  activity: StoredActivity,
  runs: readonly OccurrenceRun[],
  now: Date,
): DetachedDueStage {
  const occurrence = enabledOccurrence(activity);
  if (!occurrence || !occurrence.enabled || !firesLocally(occurrence))
    return { kind: 'not_due' };
  const scheduledFor = nextRunForEnabledActivity(occurrence, runs, now);
  const due: StoredActivity = { ...activity };
  if (scheduledFor === undefined) delete due.nextRunAt;
  else due.nextRunAt = scheduledFor;
  const computed = due.nextRunAt !== activity.nextRunAt;
  if (scheduledFor === undefined || Date.parse(scheduledFor) > now.getTime())
    return computed ? { kind: 'not_due', patch: due } : { kind: 'not_due' };
  return { kind: 'due', occurrence, scheduledFor, due };
}

export function withDueTimeUsed(
  activity: StoredActivity,
  runs: readonly OccurrenceRun[],
  now: Date,
): StoredActivity {
  const stage = detachedDueStage(activity, runs, now);
  if (stage.kind !== 'due') return activity;
  const advanced = { ...stage.due };
  advanceOccurrence(advanced, stage.occurrence, stage.scheduledFor, now);
  return advanced;
}

export function detachedDecisionNeeded(
  activity: StoredActivity,
  runs: readonly OccurrenceRun[],
  now: Date,
): 'due' | 'save' | 'none' {
  const stage = detachedDueStage(activity, runs, now);
  if (stage.kind === 'due') return 'due';
  return stage.patch === undefined ? 'none' : 'save';
}

function namedPipelineId(activity: StoredActivity): string | undefined {
  const { action } = activity;
  const pipelineId = member(action, 'pipelineId');
  return member(action, 'type') === 'worktree_pipeline' &&
    typeof pipelineId === 'string'
    ? pipelineId
    : undefined;
}

export function detachedDueOutcome(
  activity: StoredActivity,
  runs: readonly CoreAutomationRunRecord[],
  now: Date,
  inputs: DetachedDueInputs,
): DetachedDueOutcome {
  if (liveNonDaemonPeers(inputs.peers).length > 0) return { kind: 'hold' };
  const stage = detachedDueStage(activity, runs, now);
  if (stage.kind === 'not_due') return stage;
  const { occurrence, scheduledFor, due } = stage;
  if (activity.sharedPipelineReview) {
    const patch = { ...due };
    sharedReviewPass(patch, occurrence, scheduledFor, now);
    return { kind: 'pass', patch };
  }
  const advanced = { ...due };
  advanceOccurrence(advanced, occurrence, scheduledFor, now);
  const passed = Date.parse(
    typeof activity.lastScheduledFor === 'string'
      ? activity.lastScheduledFor
      : '',
  );
  if (Number.isFinite(passed) && Date.parse(scheduledFor) <= passed) {
    advanced.lastScheduledFor = activity.lastScheduledFor;
    return { kind: 'pass', patch: advanced };
  }
  if (
    hasRunForOccurrence({ recentRuns: runs }, activity.id, scheduledFor) ||
    runs.some((run) => run.id === scheduledRunId(activity.id, scheduledFor))
  )
    return { kind: 'pass', patch: advanced };
  if (
    isUsageResumeCheck({
      type: member(activity.action, 'type'),
      resumeWhen: member(activity.action, 'resumeWhen'),
    })
  )
    return { kind: 'hold' };
  if (detachedChatDispatchHolds(activity)) return { kind: 'hold' };
  if (inputs.rollbackHeld(due)) return { kind: 'hold' };
  if (creditsHoldIsCurrent(due)) {
    const patch: StoredActivity = { ...due, lastScheduledFor: scheduledFor };
    const next = computeNextAfterScheduledWindow(occurrence, scheduledFor, now);
    if (next === undefined) delete patch.nextRunAt;
    else patch.nextRunAt = next;
    return { kind: 'pass', patch };
  }
  if (usageWaitHolds(due)) return { kind: 'hold' };
  const holding = runs.filter(
    (run) => run.activityId === activity.id && automationRunHoldsActivity(run),
  );
  if (holding.length > 0) {
    const ended = holding.filter(
      (run) =>
        Date.parse(run.startedAt) < inputs.detachedSince &&
        run.target?.chatId !== undefined &&
        inputs.turn(run) === 'ended',
    );
    return ended.length > 0 ? { kind: 'end', runs: ended } : { kind: 'hold' };
  }
  const pipelineId = namedPipelineId(activity);
  if (
    pipelineId !== undefined &&
    (inputs.openInstalls === null || inputs.openInstalls.has(pipelineId))
  )
    return { kind: 'hold' };
  return { kind: 'run', scheduledFor, due, advanced };
}

export function unsupportedRunHolds(activity: StoredActivity): boolean {
  return (
    member(activity.schedule, 'kind') === 'one_time' || usageWaitHolds(activity)
  );
}
