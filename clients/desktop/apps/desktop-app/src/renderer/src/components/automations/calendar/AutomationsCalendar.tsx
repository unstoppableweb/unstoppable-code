import { useCallback, useMemo, type JSX, type ReactNode } from 'react';
import { Notice } from '@canopy/ui-shared/components';
import { usageWaitLabel } from '@canopy/desktop-shared/lib/automation-usage-wait';
import { creditsHoldLabel } from '@canopy/desktop-shared/lib/automation-credits-hold';
import {
  WorkflowScheduleLanes,
  describeLaneSummary,
  formatNextRun,
  type ScheduleLane,
  type ScheduleLaneMark,
  type ScheduleLaneMarkState,
  type WorkflowLibraryRunsIn,
} from '@canopy/ui-app/workflows';
import { automationTrigger } from '@/lib/workflows/library-projection';
import { getAutomationNextRun } from '../../panels/automations/automations-panel-data';
import type {
  AutomationAction,
  ScheduledActivity,
  ScheduledActivityRun,
} from '@canopy/desktop-shared/types';
import {
  addDays,
  addMonths,
  dayWindow,
  formatDayTitle,
  formatMonthTitle,
  formatScheduleTitle,
  formatWeekTitle,
  isSameDay,
  monthGridWindow,
  scheduleWindow,
  weekWindow,
  type DateWindow,
} from './calendarDateUtils';
import {
  buildCalendarEvents,
  calendarEventChipAttributes,
  calendarEventTone,
  formatGroupCount,
  formatGroupTimeRange,
  groupCalendarEvents,
  isCalendarEventClickable,
  isPausedOccurrence,
  type CalendarBucket,
  type CalendarEvent,
  type CalendarEventGroup,
} from './calendarEvents';
import type { CalendarView } from './calendarPreferences';
import { CalendarToolbar } from './CalendarToolbar';
import { MonthGrid } from './MonthGrid';
import { ScheduleAgenda } from './ScheduleAgenda';
import { useNowTick } from './useNowTick';

interface AutomationsCalendarProps {
  activities: ScheduledActivity[];
  recentRuns: ScheduledActivityRun[];
  calendarView: CalendarView;
  anchorDate: Date;
  showDisabled: boolean;
  /** Reserved for selection highlighting; kept for parity with the table. */
  selectedActivityId: string | null;
  onCalendarViewChange: (view: CalendarView) => void;
  onAnchorDateChange: (date: Date) => void;
  onToggleShowDisabled: (showDisabled: boolean) => void;
  onEdit: (activity: ScheduledActivity) => void;
  /**
   * Opens the result of a recorded run. With it, a past or running chip
   * opens that run instead of calling `onEdit`; upcoming chips still edit.
   */
  onOpenRun?: (runId: string) => void;
  onSelect: (id: string | null) => void;
  describeAction: (action: AutomationAction) => string;
  /** Host filters for the toolbar (the Workflows Schedule's Project filter). */
  toolbarFilters?: ReactNode;
  /**
   * Where each schedule runs, by activity id, so Day and Week group their
   * lanes as the Library groups its rows. Unknown files under Other
   * schedules.
   */
  runsInByActivityId?: ReadonlyMap<string, WorkflowLibraryRunsIn>;
  /**
   * Loads older runs, so past fires with no run loaded can show their
   * outcome. Omitted when there is nothing older to load.
   */
  loadEarlier?: { readonly onLoad: () => void; readonly loading: boolean };
}

/**
 * A lane mark's look from its group's representative fire. A predicted
 * bucket that still has fires to come reads as upcoming, not No record.
 */
function laneMarkState(
  group: CalendarEventGroup,
  now: Date,
): ScheduleLaneMarkState {
  const event = group.representative;
  if (event.kind !== 'run' && group.endsAt.getTime() >= now.getTime()) {
    return isPausedOccurrence(event) ? 'paused' : 'upcoming';
  }
  const tone = calendarEventTone(event, now);
  return tone === 'scheduled' ? 'upcoming' : tone;
}

interface LaneInputs {
  readonly activities: readonly ScheduledActivity[];
  readonly events: readonly CalendarEvent[];
  readonly groups: readonly CalendarEventGroup[];
  readonly showDisabled: boolean;
  readonly now: Date;
  readonly selectedActivityId: string | null;
  readonly runsInByActivityId?: ReadonlyMap<string, WorkflowLibraryRunsIn>;
  readonly onEventClick: (event: CalendarEvent) => void;
  readonly onOpenRun?: (runId: string) => void;
  readonly onOpenActivity: (activity: ScheduledActivity) => void;
}

/**
 * The Day and Week lanes: one per schedule shown (every one that is on,
 * and the ones that are off with Include off), plus one per deleted
 * schedule whose runs fall in the range. Marks are the hour-bucket groups.
 */
function buildScheduleLanes(input: LaneInputs): ScheduleLane[] {
  const { now } = input;
  const groupsByActivity = new Map<string, CalendarEventGroup[]>();
  for (const group of input.groups) {
    const list = groupsByActivity.get(group.activityId);
    if (list) list.push(group);
    else groupsByActivity.set(group.activityId, [group]);
  }
  const runCounts = new Map<string, { runs: number; failed: number }>();
  for (const event of input.events) {
    if (event.kind !== 'run') continue;
    const counts = runCounts.get(event.activityId) ?? { runs: 0, failed: 0 };
    runCounts.set(event.activityId, {
      runs: counts.runs + 1,
      failed: counts.failed + (event.runStatus === 'failure' ? 1 : 0),
    });
  }
  const createdAt = new Map(
    input.activities.map((activity) => [
      activity.id,
      Date.parse(activity.createdAt),
    ]),
  );
  // A predicted fire from before its schedule existed never happened, so it
  // is no mark at all, not a No record that Load earlier can never fill.
  const happened = (group: CalendarEventGroup): boolean => {
    if (group.representative.kind === 'run') return true;
    const created = createdAt.get(group.activityId);
    return (
      created === undefined ||
      Number.isNaN(created) ||
      group.endsAt.getTime() >= created
    );
  };
  // CAN-5727: a schedule held for credits skips its times until there are
  // credits again, so its lane predicts no fire still to come.
  const held = new Set(
    input.activities
      .filter(
        (activity) =>
          activity.enabled && creditsHoldLabel(activity) !== undefined,
      )
      .map((activity) => activity.id),
  );
  const predicted = (group: CalendarEventGroup): boolean =>
    !held.has(group.activityId) ||
    group.representative.kind === 'run' ||
    group.endsAt.getTime() < now.getTime();
  const marksOf = (activityId: string): ScheduleLaneMark[] =>
    (groupsByActivity.get(activityId) ?? [])
      .filter((group) => happened(group) && predicted(group))
      .map((group) => {
        const event = group.representative;
        const chip = calendarEventChipAttributes(
          event,
          input.selectedActivityId === group.activityId,
        );
        const count = formatGroupCount(group.count);
        const opens =
          (input.onOpenRun !== undefined &&
            event.kind === 'run' &&
            event.runId !== undefined) ||
          isCalendarEventClickable(event);
        return {
          key: group.key,
          at: group.at.getTime(),
          endsAt: group.endsAt.getTime(),
          state: laneMarkState(group, now),
          count: group.count,
          hoverLabel: `${formatGroupTimeRange(group)} · ${event.name}${count === null ? '' : ` ${count}`}`,
          attributes: {
            'data-testid': chip['data-testid'],
            'data-activity-id': chip['data-activity-id'],
            'data-event-kind': chip['data-event-kind'],
            'data-selected': chip['data-selected'],
            'data-run-status': chip['data-run-status'],
            'data-activity-deleted': chip['data-activity-deleted'],
            'data-event-count': group.count,
          },
          ...(opens ? { onSelect: (): void => input.onEventClick(event) } : {}),
        };
      });

  const lanes: ScheduleLane[] = [];
  const shownIds = new Set<string>();
  for (const activity of input.activities) {
    if (!activity.enabled && !input.showDisabled) continue;
    shownIds.add(activity.id);
    // CAN-5727: a credits hold, like a usage limit, shows its wait instead.
    const waiting = activity.enabled
      ? (creditsHoldLabel(activity) ?? usageWaitLabel(activity))
      : undefined;
    const next =
      activity.enabled && !held.has(activity.id)
        ? getAutomationNextRun(activity, now)
        : null;
    const nextLabel = !activity.enabled
      ? 'Off'
      : (waiting ??
        (next === null
          ? undefined
          : formatNextRun(next.getTime(), now.getTime())));
    const counts = runCounts.get(activity.id) ?? { runs: 0, failed: 0 };
    lanes.push({
      key: activity.id,
      name: activity.name,
      cadence: automationTrigger(activity, undefined, { localClock: true })
        .text,
      ...(nextLabel === undefined ? {} : { nextRunLabel: nextLabel }),
      ...(held.has(activity.id) ? { nextRunTone: 'attention' as const } : {}),
      ...(next === null ? {} : { nextRunAt: next.getTime() }),
      off: !activity.enabled,
      ...(input.runsInByActivityId?.has(activity.id)
        ? { runsIn: input.runsInByActivityId.get(activity.id) }
        : {}),
      marks: marksOf(activity.id),
      summary: describeLaneSummary(
        counts.runs,
        counts.failed,
        !activity.enabled
          ? 'off'
          : next === null || waiting !== undefined
            ? undefined
            : { label: formatNextRun(next.getTime(), now.getTime()) },
      ),
      onOpen: (): void => input.onOpenActivity(activity),
    });
  }
  // Runs of a deleted schedule keep a lane, named as the run recorded it.
  const known = new Set(input.activities.map((activity) => activity.id));
  for (const [activityId, activityGroups] of groupsByActivity) {
    if (known.has(activityId) || shownIds.has(activityId)) continue;
    const first = activityGroups[0];
    if (first === undefined) continue;
    const counts = runCounts.get(activityId) ?? { runs: 0, failed: 0 };
    lanes.push({
      key: activityId,
      name: first.representative.name,
      cadence: 'Deleted',
      off: false,
      marks: marksOf(activityId),
      summary: describeLaneSummary(counts.runs, counts.failed, undefined),
    });
  }
  return lanes;
}

function computeWindow(view: CalendarView, anchor: Date): DateWindow {
  switch (view) {
    case 'day':
      return dayWindow(anchor);
    case 'week':
      return weekWindow(anchor);
    case 'month':
      return monthGridWindow(anchor);
    case 'schedule':
      return scheduleWindow(anchor);
  }
}

function computeTitle(view: CalendarView, anchor: Date): string {
  switch (view) {
    case 'day':
      return formatDayTitle(anchor);
    case 'week':
      return formatWeekTitle(anchor);
    case 'month':
      return formatMonthTitle(anchor);
    case 'schedule':
      return formatScheduleTitle(anchor);
  }
}

/** Next anchor for prev (`-1`) / next (`+1`), branching on the sub-view span. */
function shiftAnchor(
  view: CalendarView,
  anchor: Date,
  direction: number,
): Date {
  switch (view) {
    case 'day':
      return addDays(anchor, direction);
    case 'week':
      return addDays(anchor, 7 * direction);
    case 'month':
      return addMonths(anchor, direction);
    case 'schedule':
      return addDays(anchor, 30 * direction);
  }
}

/**
 * Controlled container for the calendar view. Computes the visible window from
 * `(calendarView, anchorDate)`, memoizes occurrence enumeration + past-run
 * overlay (keyed on window milliseconds + inputs — never on `now`), and
 * renders the toolbar, the active sub-view, and an informational truncation
 * banner.
 */
export function AutomationsCalendar({
  activities,
  recentRuns,
  calendarView,
  anchorDate,
  showDisabled,
  selectedActivityId,
  onCalendarViewChange,
  onAnchorDateChange,
  onToggleShowDisabled,
  onEdit,
  onOpenRun,
  onSelect,
  describeAction,
  toolbarFilters,
  runsInByActivityId,
  loadEarlier,
}: AutomationsCalendarProps): JSX.Element {
  const now = useNowTick();

  const viewWindow = useMemo(
    () => computeWindow(calendarView, anchorDate),
    [calendarView, anchorDate],
  );
  const windowStartMs = viewWindow.start.getTime();
  const windowEndMs = viewWindow.end.getTime();
  const title = useMemo(
    () => computeTitle(calendarView, anchorDate),
    [calendarView, anchorDate],
  );

  // Intentionally NOT keyed on `now`: the now-line ticks each minute but must
  // not re-run occurrence expansion. Re-runs only on navigate / view change /
  // show-disabled toggle / data mutation.
  const { events, truncated } = useMemo(
    () =>
      buildCalendarEvents({
        activities,
        recentRuns,
        rangeStart: new Date(windowStartMs),
        rangeEnd: new Date(windowEndMs),
        includeDisabled: showDisabled,
      }),
    [activities, recentRuns, windowStartMs, windowEndMs, showDisabled],
  );

  // Only the Month overview buckets fires by day; Day / Week time grids and the
  // Schedule agenda bucket by hour, so a short-interval automation reads as one
  // "(N times)" row per hour rather than a single all-day row. Condensing keeps
  // short-interval automations from flooding the view. Keyed off `events` +
  // `bucket`, never `now`.
  const bucket: CalendarBucket = calendarView === 'month' ? 'day' : 'hour';
  const groups = useMemo(
    () => groupCalendarEvents(events, bucket),
    [events, bucket],
  );

  const handleEventClick = useCallback(
    (event: CalendarEvent): void => {
      // A recorded run, running ones included, opens what that run did.
      if (onOpenRun && event.kind === 'run' && event.runId !== undefined) {
        if (event.activity !== null) onSelect(event.activity.id);
        onOpenRun(event.runId);
        return;
      }
      if (event.activity === null) {
        return;
      }
      onSelect(event.activity.id);
      onEdit(event.activity);
    },
    [onEdit, onOpenRun, onSelect],
  );

  const laneRange = useMemo(
    () => ({ start: windowStartMs, end: windowEndMs }),
    [windowEndMs, windowStartMs],
  );
  const lanes = useMemo(
    () =>
      calendarView === 'day' || calendarView === 'week'
        ? buildScheduleLanes({
            activities,
            events,
            groups,
            showDisabled,
            now,
            selectedActivityId,
            runsInByActivityId,
            onEventClick: handleEventClick,
            onOpenRun,
            onOpenActivity: (activity): void => {
              onSelect(activity.id);
              onEdit(activity);
            },
          })
        : [],
    [
      activities,
      calendarView,
      events,
      groups,
      handleEventClick,
      now,
      onEdit,
      onOpenRun,
      onSelect,
      runsInByActivityId,
      selectedActivityId,
      showDisabled,
    ],
  );

  const handlePrev = (): void => {
    onAnchorDateChange(shiftAnchor(calendarView, anchorDate, -1));
  };
  const handleNext = (): void => {
    onAnchorDateChange(shiftAnchor(calendarView, anchorDate, 1));
  };
  const handleToday = (): void => {
    onAnchorDateChange(new Date());
  };

  return (
    <div data-testid="automations-calendar" className="flex flex-col gap-3">
      <CalendarToolbar
        title={title}
        calendarView={calendarView}
        showDisabled={showDisabled}
        onToday={handleToday}
        onPrev={handlePrev}
        onNext={handleNext}
        onCalendarViewChange={onCalendarViewChange}
        onToggleShowDisabled={onToggleShowDisabled}
        filters={toolbarFilters}
      />
      {truncated && (
        <Notice
          intent="attention"
          data-testid="automations-calendar-truncated-banner"
        >
          Some workflows have more occurrences than can be shown in this range.
        </Notice>
      )}
      {(calendarView === 'day' || calendarView === 'week') && (
        <WorkflowScheduleLanes
          lanes={lanes}
          view={calendarView}
          range={laneRange}
          now={now.getTime()}
          {...(loadEarlier
            ? {
                onLoadEarlier: loadEarlier.onLoad,
                loadingEarlier: loadEarlier.loading,
              }
            : {})}
        />
      )}
      {calendarView === 'month' && (
        <MonthGrid
          anchorDate={anchorDate}
          groups={groups}
          now={now}
          selectedActivityId={selectedActivityId}
          onEventClick={handleEventClick}
          onAnchorDateChange={onAnchorDateChange}
          onCalendarViewChange={onCalendarViewChange}
        />
      )}
      {calendarView === 'schedule' && (
        <ScheduleAgenda
          groups={groups}
          now={now}
          isAnchoredToday={isSameDay(anchorDate, now)}
          describeAction={describeAction}
          selectedActivityId={selectedActivityId}
          onEventClick={handleEventClick}
        />
      )}
    </div>
  );
}
