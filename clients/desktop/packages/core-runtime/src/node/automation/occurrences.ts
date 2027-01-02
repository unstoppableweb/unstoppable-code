import { createHash, randomUUID } from 'node:crypto';
import { getNextCronRun } from '@canopy/pipeline-interop/cron-schedule';
import { automationRunHoldsActivity } from '@canopy/protocol/automations';
import type { WorkerPipelineExecutionStatus } from '@canopy/protocol/canopy-core';

export interface OccurrenceActivity {
  readonly schedule: {
    readonly kind: string;
    readonly expression?: unknown;
    readonly runAt?: unknown;
  };
}

export interface EnabledOccurrenceActivity extends OccurrenceActivity {
  readonly id: string;
  readonly enabled: boolean;
  readonly executionLocation?: unknown;
  readonly sharedPipelineReview?: unknown;
  readonly lastScheduledFor?: string | undefined;
  readonly nextRunAt?: string | undefined;
}

export interface OccurrenceAdvanceRecord {
  readonly id: string;
  lastScheduledFor?: unknown;
  nextRunAt?: unknown;
  enabled?: unknown;
  usageLimitWait?: unknown;
  workflowLimitWait?: unknown;
}

export interface OccurrenceRun {
  readonly activityId: string;
  readonly scheduledFor: string;
  readonly status: string;
}

export const MAX_MISSED_BACKFILL_RUNS = 50;
export const MISSED_BACKFILL_TIME_BUDGET_MS = 50;

function cronExpression(activity: OccurrenceActivity): string | undefined {
  const { schedule } = activity;
  return schedule.kind === 'cron' && typeof schedule.expression === 'string'
    ? schedule.expression
    : undefined;
}

export function firesLocally(activity: {
  readonly executionLocation?: unknown;
}): boolean {
  return (
    activity.executionLocation === undefined ||
    activity.executionLocation === 'local'
  );
}

export function missedOccurrenceRunId(
  activityId: string,
  scheduledFor: string,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([activityId, scheduledFor]))
    .digest('hex');
  return `missed-${digest}`;
}

export function scheduledRunId(
  activityId: string,
  scheduledFor: string,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([activityId, scheduledFor]))
    .digest('hex');
  return `scheduled-${digest}`;
}

const SCHEDULED_RUN_ID = /^scheduled-[0-9a-f]{64}$/;
const MANUAL_RUN_ID =
  /^daemon-run-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function manualRunId(): string {
  return `daemon-run-${randomUUID()}`;
}

export function isUnattendedScheduledRun(run: {
  readonly id: string;
  readonly result?:
    | { readonly pipelineExecutionId?: string | undefined }
    | undefined;
}): boolean {
  return (
    (SCHEDULED_RUN_ID.test(run.id) || MANUAL_RUN_ID.test(run.id)) &&
    run.result?.pipelineExecutionId === run.id
  );
}

export function hasRunForOccurrence(
  file: { readonly recentRuns: readonly OccurrenceRun[] },
  activityId: string,
  scheduledFor: string,
): boolean {
  return file.recentRuns.some(
    (run) =>
      run.activityId === activityId &&
      run.scheduledFor === scheduledFor &&
      (run.status === 'running' ||
        run.status === 'success' ||
        run.status === 'failure' ||
        run.status === 'skipped'),
  );
}

export function computeNextAfterScheduledWindow(
  activity: OccurrenceActivity,
  scheduledFor: string,
  now: Date,
): string | undefined {
  const expression = cronExpression(activity);
  if (expression === undefined) return undefined;
  const scheduledTime = Date.parse(scheduledFor);
  const baseTime = Math.max(
    Number.isFinite(scheduledTime) ? scheduledTime : now.getTime(),
    now.getTime(),
  );
  return getNextCronRun(expression, new Date(baseTime))?.toISOString();
}

export function nextRunForEnabledActivity(
  activity: EnabledOccurrenceActivity,
  runs: readonly OccurrenceRun[],
  now: Date,
  options: { preserveExistingCronNextRun?: boolean } = {},
): string | undefined {
  if (!activity.enabled || !firesLocally(activity)) return undefined;
  if (activity.schedule.kind === 'one_time') {
    const runAt = activity.schedule.runAt;
    if (typeof runAt !== 'string') return undefined;
    if (activity.sharedPipelineReview && activity.lastScheduledFor === runAt) {
      return undefined;
    }
    if (hasRunForOccurrence({ recentRuns: runs }, activity.id, runAt)) {
      return undefined;
    }
    const passed = Date.parse(activity.lastScheduledFor ?? '');
    if (Number.isFinite(passed) && Date.parse(runAt) <= passed)
      return undefined;
    return runAt;
  }
  if (
    options.preserveExistingCronNextRun !== false &&
    activity.nextRunAt &&
    Number.isFinite(Date.parse(activity.nextRunAt))
  ) {
    return activity.nextRunAt;
  }
  const expression = cronExpression(activity);
  if (expression === undefined) return undefined;
  const passed = Date.parse(activity.lastScheduledFor ?? '');
  return getNextCronRun(
    expression,
    Number.isFinite(passed) && passed > now.getTime() ? new Date(passed) : now,
  )?.toISOString();
}

export function sharedReviewPass(
  record: OccurrenceAdvanceRecord,
  schedule: OccurrenceActivity,
  scheduledFor: string,
  now: Date,
): void {
  delete record.usageLimitWait;
  delete record.workflowLimitWait;
  record.lastScheduledFor = scheduledFor;
  const next = computeNextAfterScheduledWindow(schedule, scheduledFor, now);
  if (next === undefined) delete record.nextRunAt;
  else record.nextRunAt = next;
}

export function advanceOccurrence(
  record: OccurrenceAdvanceRecord,
  schedule: OccurrenceActivity,
  scheduledFor: string,
  now: Date,
): void {
  sharedReviewPass(record, schedule, scheduledFor, now);
  if (schedule.schedule.kind === 'one_time') record.enabled = false;
}

export function holdingRunBlocks(
  runs: readonly (OccurrenceRun & {
    readonly id: string;
    readonly result?:
      | { readonly pipelineExecutionId?: string | undefined }
      | undefined;
  })[],
  activityId: string,
  live: ReadonlySet<string>,
): boolean {
  return runs.some(
    (run) =>
      run.activityId === activityId &&
      automationRunHoldsActivity(run) &&
      !live.has(run.id),
  );
}

export interface ScheduleCustodyPeer {
  readonly hostKind: string;
}

export function liveNonDaemonPeers(
  peers: readonly ScheduleCustodyPeer[] | null,
): readonly string[] {
  if (peers === null) return ['unknown'];
  return peers
    .map(({ hostKind }) => hostKind)
    .filter((hostKind) => hostKind !== 'daemon');
}

export function triggerForScheduledOccurrence(
  activity: OccurrenceActivity,
  scheduledFor: string,
  now: Date,
): 'scheduled' | 'catch_up' {
  const expression = cronExpression(activity);
  if (expression === undefined) return 'scheduled';
  const next = getNextCronRun(expression, new Date(scheduledFor));
  return next && next.getTime() <= now.getTime() ? 'catch_up' : 'scheduled';
}

export interface MissedOccurrenceRun<Target> {
  id: string;
  activityId: string;
  activityName: string;
  scheduledFor: string;
  manual: false;
  trigger: 'catch_up';
  executionLocation: 'local';
  status: 'missed';
  startedAt: string;
  completedAt: string;
  target?: Target;
  omittedCount?: number;
  missedOccurrencesTruncated?: true;
}

export function missedOccurrenceRuns<Target>(
  activity: OccurrenceActivity & {
    readonly id: string;
    readonly name: string;
  },
  dispatchedScheduledFor: string,
  now: Date,
  target: Target | undefined,
  clock: () => number = Date.now,
): MissedOccurrenceRun<Target>[] {
  const expression = cronExpression(activity);
  if (expression === undefined) return [];
  const stored: MissedOccurrenceRun<Target>[] = [];
  let omittedCount = 0;
  let enumeratedCount = 0;
  let enumerationComplete = false;
  let cursor = new Date(dispatchedScheduledFor);
  const deadline = clock() + MISSED_BACKFILL_TIME_BUDGET_MS;
  while (enumeratedCount < 10_000) {
    if (enumeratedCount > 0 && clock() > deadline) break;
    const next = getNextCronRun(expression, cursor);
    if (!next || next.getTime() > now.getTime()) {
      enumerationComplete = true;
      break;
    }
    enumeratedCount += 1;
    if (stored.length < MAX_MISSED_BACKFILL_RUNS) {
      const timestamp = next.toISOString();
      stored.push({
        id: missedOccurrenceRunId(activity.id, timestamp),
        activityId: activity.id,
        activityName: activity.name,
        scheduledFor: timestamp,
        manual: false,
        trigger: 'catch_up',
        executionLocation: 'local',
        status: 'missed',
        startedAt: timestamp,
        completedAt: now.toISOString(),
        ...(target ? { target } : {}),
      });
    } else {
      omittedCount += 1;
    }
    cursor = next;
  }
  const newestStored = stored[stored.length - 1];
  if (newestStored) {
    if (omittedCount > 0) newestStored.omittedCount = omittedCount;
    if (!enumerationComplete) newestStored.missedOccurrencesTruncated = true;
  }
  return stored;
}

export interface WorkflowRunOutcome {
  status: 'success' | 'failure' | 'canceled';
  error?: string;
}

export function workflowRunOutcome(
  status: WorkerPipelineExecutionStatus | 'missing' | 'discarded',
): WorkflowRunOutcome | null {
  switch (status) {
    case 'success':
      return { status: 'success' };
    case 'failure':
      return { status: 'failure' };
    case 'cancelled':
    case 'discarded':
      return { status: 'canceled' };
    case 'missing':
      return {
        status: 'failure',
        error: "The workflow's run record is missing.",
      };
    case 'pending':
    case 'running':
    case 'paused':
      return null;
  }
}
