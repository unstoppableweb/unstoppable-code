// CAN-5727: a recurring schedule whose scheduled run was refused for want of
// AI Credits carries a persisted hold. Desktop main's scheduler, core-daemon's
// detached scheduler and every view of a schedule's status read it through
// these helpers, so they agree on when the hold counts. Pure: no I/O.

/** The stored schedule fields a hold reads; any record shape can pass. */
type CreditsHoldSource =
  | {
      readonly enabled?: unknown;
      readonly schedule?: unknown;
      readonly action?: unknown;
      readonly executionContext?: unknown;
      readonly executionLocation?: unknown;
      readonly creditsHold?: unknown;
    }
  | Readonly<Record<string, unknown>>;

/**
 * A short fingerprint of what the schedule runs, when and as whom. A hold
 * set under one fingerprint ends once the person changes any of them; a
 * run's result, which writes other fields, leaves it alone.
 */
export function creditsHoldScheduleKey(activity: CreditsHoldSource): string {
  return fingerprint(
    JSON.stringify([
      activity.schedule ?? null,
      activity.action ?? null,
      activity.executionContext ?? null,
    ]),
  );
}

/**
 * A short fingerprint of a project workflow's definition as read from its
 * checkout. A hold on a schedule that runs one keeps it, so an edit to the
 * file, which no save in the app records, ends the hold at the next due
 * time.
 */
export function creditsHoldWorkflowRevision(definition: unknown): string {
  return fingerprint(JSON.stringify(definition ?? null));
}

/** FNV-1a, 32-bit: stable across hosts and never stores the text itself. */
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Whether a listed schedule shows as waiting for credits. Main ends a hold
 * in the same write as any edit or switch, and drops one that no longer
 * counts, so a view needs only its presence on a schedule that is on and
 * recurs. A view's copy of the action can differ from the stored one (a
 * converted chat automation shows its chat action), so it never compares
 * {@link creditsHoldScheduleKey}.
 */
export function creditsHoldShown(activity: CreditsHoldSource): boolean {
  const schedule = activity.schedule;
  return (
    isRecord(activity.creditsHold) &&
    // A schedule in the cloud runs there; this computer's hold is stale.
    activity.executionLocation !== 'cloud' &&
    activity.enabled === true &&
    isRecord(schedule) &&
    schedule.kind === 'cron'
  );
}

/**
 * A stored hold counts only while the schedule is on, recurs, and still
 * runs what it ran when the hold was set. A one-time schedule's refused run
 * already used it. Read it over the stored record, never a view's copy.
 */
export function creditsHoldIsCurrent(activity: CreditsHoldSource): boolean {
  const hold = activity.creditsHold;
  const schedule = activity.schedule;
  return (
    isRecord(hold) &&
    typeof hold.scheduleKey === 'string' &&
    activity.executionLocation !== 'cloud' &&
    activity.enabled === true &&
    isRecord(schedule) &&
    schedule.kind === 'cron' &&
    hold.scheduleKey === creditsHoldScheduleKey(activity)
  );
}
