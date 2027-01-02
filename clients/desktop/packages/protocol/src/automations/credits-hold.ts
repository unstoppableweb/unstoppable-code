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

export function creditsHoldScheduleKey(activity: CreditsHoldSource): string {
  return fingerprint(
    JSON.stringify([
      activity.schedule ?? null,
      activity.action ?? null,
      activity.executionContext ?? null,
    ]),
  );
}

export function creditsHoldWorkflowRevision(definition: unknown): string {
  return fingerprint(JSON.stringify(definition ?? null));
}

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

export function creditsHoldShown(activity: CreditsHoldSource): boolean {
  const schedule = activity.schedule;
  return (
    isRecord(activity.creditsHold) &&
    activity.executionLocation !== 'cloud' &&
    activity.enabled === true &&
    isRecord(schedule) &&
    schedule.kind === 'cron'
  );
}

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
