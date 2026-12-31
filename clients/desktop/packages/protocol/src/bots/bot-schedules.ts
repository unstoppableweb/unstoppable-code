import { z } from 'zod';
import { automationCronExpressionError } from '../automations';
import { creditsHoldShown } from '../automations/credits-hold';

export interface BotScheduleSource {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly schedule:
    | {
        readonly kind: 'cron';
        readonly expression: string;
        readonly timezone: string;
      }
    | {
        readonly kind: 'one_time';
        readonly runAt: string;
        readonly timezone: string;
      };
  readonly action: { readonly type: string; readonly purpose?: string };
  readonly nextRunAt?: string;
  readonly lastResult?: {
    readonly status: string;
    readonly completedAt: string;
  };
  readonly usageLimitWait?: { readonly scheduledFor: string };
  readonly creditsHold?: unknown;
  readonly executionContext?: string;
  readonly disabledReason?: string;
  readonly reviewHold?: string;
  readonly executionLocation?: string;
  readonly ownedPipeline?: { readonly chatEditable: boolean };
}

export type BotScheduleHold = 'shared-bot' | 'bot-template' | 'other';

export type BotSchedule =
  | { readonly kind: 'cron'; readonly expression: string }
  | { readonly kind: 'once'; readonly runAt: string }
  | { readonly kind: 'unknown' };

export type BotScheduleStatus =
  | { readonly kind: 'held'; readonly hold: BotScheduleHold }
  | { readonly kind: 'off'; readonly reason?: string }
  | { readonly kind: 'waiting-for-usage-limit' }
  | { readonly kind: 'waiting-for-credits' }
  | { readonly kind: 'on' };

export type BotScheduleRunStatus =
  | 'success'
  | 'failure'
  | 'skipped'
  | 'canceled';

export interface BotScheduleRow {
  readonly id: string;
  readonly name: string;
  readonly kind: 'chat' | 'workflow';
  readonly schedule: BotSchedule;
  readonly status: BotScheduleStatus;
  readonly nextRunAt?: string;
  readonly lastResult?: {
    readonly status: BotScheduleRunStatus;
    readonly completedAt: string;
  };
  readonly local: boolean;
  readonly switchable: boolean;
}

const CHAT_ACTION_TYPES: ReadonlySet<string> = new Set([
  'app_advisor_prompt',
  'standalone_prompt',
  'worktree_prompt',
  'worktree_session_prompt',
]);

const RUN_STATUSES: ReadonlySet<string> = new Set<BotScheduleRunStatus>([
  'success',
  'failure',
  'skipped',
  'canceled',
]);

function isRunStatus(value: string): value is BotScheduleRunStatus {
  return RUN_STATUSES.has(value);
}

function isIsoTime(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    z.iso.datetime({ offset: true }).safeParse(value).success
  );
}

export function parseBotScheduleHold(value: unknown): BotScheduleHold | null {
  if (value === undefined) return null;
  if (value === 'shared-bot' || value === 'bot-template') return value;
  return 'other';
}

export function isBotSchedule(activity: BotScheduleSource): boolean {
  return activity.action.purpose === undefined;
}

function readSchedule(activity: BotScheduleSource): BotSchedule {
  const { schedule } = activity;
  if (schedule.timezone !== 'local') return { kind: 'unknown' };
  switch (schedule.kind) {
    case 'cron':
      return automationCronExpressionError(schedule.expression) === null
        ? { kind: 'cron', expression: schedule.expression }
        : { kind: 'unknown' };
    case 'one_time':
      return isIsoTime(schedule.runAt)
        ? { kind: 'once', runAt: schedule.runAt }
        : { kind: 'unknown' };
    default:
      return { kind: 'unknown' };
  }
}

export function botScheduleIsOn(status: BotScheduleStatus): boolean {
  return (
    status.kind === 'on' ||
    status.kind === 'waiting-for-usage-limit' ||
    status.kind === 'waiting-for-credits'
  );
}

function readStatus(activity: BotScheduleSource): BotScheduleStatus {
  const hold = parseBotScheduleHold(activity.reviewHold);
  if (hold !== null) return { kind: 'held', hold };
  if (!activity.enabled) {
    return activity.disabledReason !== undefined &&
      activity.disabledReason.length > 0
      ? { kind: 'off', reason: activity.disabledReason }
      : { kind: 'off' };
  }
  const wait = activity.usageLimitWait;
  if (
    wait !== undefined &&
    activity.nextRunAt !== undefined &&
    wait.scheduledFor === activity.nextRunAt
  )
    return { kind: 'waiting-for-usage-limit' };
  if (creditsHoldShown(activity)) return { kind: 'waiting-for-credits' };
  return { kind: 'on' };
}

function readKind(activity: BotScheduleSource): BotScheduleRow['kind'] {
  const owned = activity.ownedPipeline;
  return CHAT_ACTION_TYPES.has(activity.action.type) &&
    (owned === undefined || owned.chatEditable === true)
    ? 'chat'
    : 'workflow';
}

export function botScheduleRow(
  activity: BotScheduleSource,
  now: Date,
): BotScheduleRow {
  const schedule = readSchedule(activity);
  const status = readStatus(activity);
  const local =
    activity.executionLocation === undefined ||
    activity.executionLocation === 'local';
  const next = activity.nextRunAt;
  const showNext =
    status.kind === 'on' &&
    isIsoTime(next) &&
    Date.parse(next) >= now.getTime();
  const last = activity.lastResult;
  return {
    id: activity.id,
    name: activity.name,
    kind: readKind(activity),
    schedule,
    status,
    ...(showNext ? { nextRunAt: next } : {}),
    ...(last !== undefined &&
    isRunStatus(last.status) &&
    isIsoTime(last.completedAt)
      ? {
          lastResult: { status: last.status, completedAt: last.completedAt },
        }
      : {}),
    local,
    switchable: status.kind !== 'held' && local && schedule.kind !== 'unknown',
  };
}

export function botScheduleRows(
  activities: readonly BotScheduleSource[],
  now: Date,
): BotScheduleRow[] {
  return activities
    .filter(isBotSchedule)
    .map((activity) => botScheduleRow(activity, now))
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name, 'en') ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
}
