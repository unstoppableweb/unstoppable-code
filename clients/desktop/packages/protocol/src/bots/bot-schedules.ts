/**
 * A Bot's schedules as its settings list them (CAN-10489 slice 1). One row
 * shape for every host: the desktop's Schedules tab and the web Portal's
 * read-only copy. Pure: no I/O.
 *
 * Hosts pass only records whose target is the Bot (`workflowTargetsBot` over
 * main's target read). These functions read each record at read time and
 * never throw: a stored value they don't know shows as a read-only row.
 *
 * A row never carries a prompt, a run's message, workflow inputs, a model
 * or plugins, so the Portal can show it as it is.
 */
import { z } from 'zod';
import { automationCronExpressionError } from '../automations';
import { creditsHoldShown } from '../automations/credits-hold';

/**
 * The fields of a stored schedule these rows read. Main's and the renderer's
 * `ScheduledActivity` satisfy it, so this package needs no
 * `@canopy/desktop-shared`; a trigger kind added there fails that check.
 */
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
  /** CAN-5727: set while main holds the schedule for AI Credits. */
  readonly creditsHold?: unknown;
  readonly executionContext?: string;
  readonly disabledReason?: string;
  readonly reviewHold?: string;
  readonly executionLocation?: string;
  readonly ownedPipeline?: { readonly chatEditable: boolean };
}

/**
 * Why a held schedule is held. Any stored hold value holds the schedule;
 * only these two name where it came from.
 */
export type BotScheduleHold = 'shared-bot' | 'bot-template' | 'other';

export type BotSchedule =
  | { readonly kind: 'cron'; readonly expression: string }
  | { readonly kind: 'once'; readonly runAt: string }
  /** A trigger this build can't read: shown, never switched here. */
  | { readonly kind: 'unknown' };

export type BotScheduleStatus =
  | { readonly kind: 'held'; readonly hold: BotScheduleHold }
  /** `reason` is main's own text for why it turned the schedule off. */
  | { readonly kind: 'off'; readonly reason?: string }
  | { readonly kind: 'waiting-for-usage-limit' }
  /** CAN-5727: on, but held until its AI Credits return. */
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
  /**
   * `chat`: one record that sends a prompt, which Delete removes.
   * `workflow`: a schedule of a workflow, changed in the editor.
   */
  readonly kind: 'chat' | 'workflow';
  readonly schedule: BotSchedule;
  readonly status: BotScheduleStatus;
  /** Set only while the schedule is on and the time is still ahead. */
  readonly nextRunAt?: string;
  readonly lastResult?: {
    readonly status: BotScheduleRunStatus;
    readonly completedAt: string;
  };
  /** False for a cloud stub or a location this build doesn't know. */
  readonly local: boolean;
  /** Whether the row's switch may pause and resume it. */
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

/** A stored hold as read: absent is not held, any other value holds. */
export function parseBotScheduleHold(value: unknown): BotScheduleHold | null {
  if (value === undefined) return null;
  if (value === 'shared-bot' || value === 'bot-template') return value;
  return 'other';
}

/**
 * Whether a record is one of the Bot's schedules. A `purpose` marks a chat's
 * own send (a scheduled message, a usage-limit check, a Home send), which
 * stays with that chat, so only records without one are listed.
 */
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

/**
 * Whether a schedule is switched on, whatever it waits for: a usage limit or
 * AI Credits (CAN-5727) hold an enabled schedule, never turn it off.
 */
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

/** The row a Bot's settings show for one of its schedules. */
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

/** A Bot's schedules as rows, by name and then id, as every host lists them. */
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
