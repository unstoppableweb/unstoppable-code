import { enumerateAutomationOccurrences } from '@canopy/desktop-shared/lib/automations';
import type {
  AutomationRunStatus,
  ScheduledActivity,
  ScheduledActivityRun,
} from '@canopy/desktop-shared/types';

export type CalendarEventKind = 'occurrence' | 'run';

export interface CalendarEvent {
  key: string;
  kind: CalendarEventKind;
  activityId: string;
  activity: ScheduledActivity | null;
  name: string;
  at: Date;
  runStatus: AutomationRunStatus | null;
  activityDeleted: boolean;
  runId?: string;
}

export interface BuildCalendarEventsParams {
  activities: ScheduledActivity[];
  recentRuns: ScheduledActivityRun[];
  rangeStart: Date;
  rangeEnd: Date;
  includeDisabled: boolean;
}

export interface BuildCalendarEventsResult {
  events: CalendarEvent[];
  truncated: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const MAX_OCCURRENCES_PER_ACTIVITY_PER_DAY = 1500;

function windowOccurrenceCap(rangeStart: Date, rangeEnd: Date): number {
  const span = rangeEnd.getTime() - rangeStart.getTime();
  const days = Math.max(1, Math.ceil(span / DAY_MS));
  return days * MAX_OCCURRENCES_PER_ACTIVITY_PER_DAY;
}

export function buildCalendarEvents(
  params: BuildCalendarEventsParams,
): BuildCalendarEventsResult {
  const { activities, recentRuns, rangeStart, rangeEnd, includeDisabled } =
    params;

  const { occurrences, truncated } = enumerateAutomationOccurrences(
    activities,
    {
      rangeStart,
      rangeEnd,
      includeDisabled,
      maxOccurrencesPerActivity: windowOccurrenceCap(rangeStart, rangeEnd),
    },
  );

  const activityById = new Map<string, ScheduledActivity>();
  for (const activity of activities) {
    activityById.set(activity.id, activity);
  }

  const rangeStartTime = rangeStart.getTime();
  const rangeEndTime = rangeEnd.getTime();

  const runKeys = new Set<string>();
  const runEvents: CalendarEvent[] = [];
  for (const run of recentRuns) {
    const at = new Date(run.scheduledFor);
    const atTime = at.getTime();
    if (Number.isNaN(atTime)) {
      continue;
    }
    if (atTime < rangeStartTime || atTime >= rangeEndTime) {
      continue;
    }
    const activity = activityById.get(run.activityId) ?? null;
    runKeys.add(`${run.activityId}:${atTime}`);
    runEvents.push({
      key: `run:${run.id}`,
      kind: 'run',
      activityId: run.activityId,
      activity,
      name: activity?.name ?? run.activityName,
      at,
      runStatus: run.status,
      activityDeleted: activity === null,
      runId: run.id,
    });
  }

  const occurrenceEvents: CalendarEvent[] = [];
  for (const occurrence of occurrences) {
    if (runKeys.has(occurrence.key)) {
      continue;
    }
    occurrenceEvents.push({
      key: `occurrence:${occurrence.key}`,
      kind: 'occurrence',
      activityId: occurrence.activity.id,
      activity: occurrence.activity,
      name: occurrence.activity.name,
      at: occurrence.occursAt,
      runStatus: null,
      activityDeleted: false,
    });
  }

  const events = [...occurrenceEvents, ...runEvents].sort(
    (left, right) => left.at.getTime() - right.at.getTime(),
  );

  return { events, truncated };
}

export function isCalendarEventClickable(event: CalendarEvent): boolean {
  return event.activity !== null;
}

export interface CalendarEventChipAttributes {
  'data-testid': 'automations-calendar-event';
  'data-activity-id': string;
  'data-event-kind': CalendarEventKind;
  'aria-selected'?: true;
  'data-selected'?: 'true';
  'data-run-status'?: AutomationRunStatus;
  'data-activity-deleted'?: 'true';
}

export function calendarEventChipAttributes(
  event: CalendarEvent,
  selected = false,
): CalendarEventChipAttributes {
  const attributes: CalendarEventChipAttributes = {
    'data-testid': 'automations-calendar-event',
    'data-activity-id': event.activityId,
    'data-event-kind': event.kind,
  };
  if (selected) {
    attributes['aria-selected'] = true;
    attributes['data-selected'] = 'true';
  }
  if (event.runStatus !== null) {
    attributes['data-run-status'] = event.runStatus;
  }
  if (event.activityDeleted) {
    attributes['data-activity-deleted'] = 'true';
  }
  return attributes;
}

export function calendarEventInk(event: CalendarEvent): string {
  if (event.kind !== 'run') return 'fg-info';
  switch (event.runStatus) {
    case 'success':
      return 'fg-success-strong';
    case 'failure':
      return 'fg-destructive';
    case 'running':
      return 'fg-info';
    case 'missed':
      return 'fg-warning';
    default:
      return 'fg-secondary';
  }
}

export function isPausedOccurrence(event: CalendarEvent): boolean {
  return (
    event.kind === 'occurrence' &&
    event.activity !== null &&
    !event.activity.enabled
  );
}

export type CalendarEventTone =
  | 'success'
  | 'failure'
  | 'running'
  | 'missed'
  | 'neutral'
  | 'scheduled'
  | 'paused';

export function calendarEventTone(event: CalendarEvent): CalendarEventTone;
export function calendarEventTone(
  event: CalendarEvent,
  now: Date,
): CalendarEventTone | 'no-record';
export function calendarEventTone(
  event: CalendarEvent,
  now?: Date,
): CalendarEventTone | 'no-record' {
  if (event.kind !== 'run') {
    if (isPausedOccurrence(event)) return 'paused';
    return now !== undefined && event.at.getTime() < now.getTime()
      ? 'no-record'
      : 'scheduled';
  }
  switch (event.runStatus) {
    case 'success':
    case 'failure':
    case 'running':
    case 'missed':
      return event.runStatus;
    default:
      return 'neutral';
  }
}

export function formatEventTime(at: Date): string {
  return at.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
}

export type CalendarBucket = 'hour' | 'day';

export interface CalendarEventGroup {
  key: string;
  activityId: string;
  at: Date;
  endsAt: Date;
  representative: CalendarEvent;
  count: number;
}

const RUN_STATUS_SEVERITY: Record<AutomationRunStatus, number> = {
  failure: 5,
  missed: 4,
  running: 3,
  canceled: 2,
  skipped: 1,
  success: 0,
};

function bucketKeyFor(at: Date, bucket: CalendarBucket): string {
  const base = `${at.getFullYear()}-${at.getMonth()}-${at.getDate()}`;
  return bucket === 'hour' ? `${base}-${at.getHours()}` : base;
}

function runSeverity(event: CalendarEvent): number {
  return event.runStatus === null ? -1 : RUN_STATUS_SEVERITY[event.runStatus];
}

export function groupCalendarEvents(
  events: CalendarEvent[],
  bucket: CalendarBucket,
): CalendarEventGroup[] {
  const byKey = new Map<string, CalendarEvent[]>();
  for (const event of events) {
    const key = `${event.kind}:${event.activityId}:${bucketKeyFor(
      event.at,
      bucket,
    )}`;
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, [event]);
    } else {
      existing.push(event);
    }
  }

  const groups: CalendarEventGroup[] = [];
  byKey.forEach((bucketEvents, key) => {
    const sorted = [...bucketEvents].sort(
      (left, right) => left.at.getTime() - right.at.getTime(),
    );
    const earliest = sorted[0];
    const latest = sorted[sorted.length - 1];
    if (earliest === undefined || latest === undefined) {
      return;
    }
    let representative = earliest;
    if (earliest.kind === 'run') {
      for (const event of sorted) {
        if (runSeverity(event) > runSeverity(representative)) {
          representative = event;
        }
      }
    }
    groups.push({
      key: `group:${key}`,
      activityId: earliest.activityId,
      at: earliest.at,
      endsAt: latest.at,
      representative,
      count: sorted.length,
    });
  });

  groups.sort((left, right) => left.at.getTime() - right.at.getTime());
  return groups;
}

export function formatGroupCount(count: number): string | null {
  return count > 1 ? `(${count} times)` : null;
}

export function formatGroupTimeRange(group: CalendarEventGroup): string {
  const start = formatEventTime(group.at);
  if (group.endsAt.getTime() <= group.at.getTime()) {
    return start;
  }
  return `${start} – ${formatEventTime(group.endsAt)}`;
}
