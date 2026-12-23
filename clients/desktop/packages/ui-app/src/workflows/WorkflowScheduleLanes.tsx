'use client';

import { useMemo, type CSSProperties, type JSX } from 'react';
import {
  Button,
  CalendarNowMark,
  Divider,
  HoverCard,
  ScheduleLaneLegendSwatch,
  ScheduleLaneMark,
  StatusLabel,
  Surface,
  type ScheduleLaneMarkTone,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { WorkflowLibraryGroupTitle } from './WorkflowsLibrary';
import {
  groupScheduleLanes,
  laneFraction,
  laneRangeHolds,
  lanesHaveNoRecord,
  type ScheduleLane,
  type ScheduleLaneMark as ScheduleLaneMarkData,
  type ScheduleLaneRange,
} from './workflow-schedule-lanes';
import { formatRunClock } from './workflow-time';

/** One axis label and where it sits on the track. */
export interface ScheduleLaneAxisLabel {
  readonly key: string;
  readonly label: string;
  /** Share of the track, 0–1. */
  readonly at: number;
  /** Today's label in a Week, drawn in the primary ink. */
  readonly current?: boolean;
}

/**
 * The axis of a Day (a label every three hours) or a Week (one per day),
 * in the viewer's locale.
 */
export function scheduleLaneAxis(
  view: 'day' | 'week',
  range: ScheduleLaneRange,
  now: number,
  locale?: string,
): readonly ScheduleLaneAxisLabel[] {
  if (view === 'day') {
    const hour = new Intl.DateTimeFormat(locale, { hour: 'numeric' });
    return Array.from({ length: 8 }, (_unused, index) => {
      const at = new Date(range.start);
      at.setHours(index * 3, 0, 0, 0);
      return {
        key: `h${String(index * 3)}`,
        label: hour.format(at),
        at: laneFraction(at.getTime(), range),
      };
    });
  }
  const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short' });
  return Array.from({ length: 7 }, (_unused, index) => {
    const day = new Date(range.start);
    day.setDate(day.getDate() + index);
    day.setHours(0, 0, 0, 0);
    const next = new Date(day);
    next.setDate(next.getDate() + 1);
    return {
      key: `d${String(index)}`,
      label: `${weekday.format(day)} ${String(day.getDate())}`,
      at: laneFraction(day.getTime(), range),
      current: now >= day.getTime() && now < next.getTime(),
    };
  });
}

/** The Workflow column: 260px to 400px, a quarter of the card between. */
const NAME_COLUMN_STYLE: CSSProperties = {
  width: 'clamp(16.25rem, 25%, 25rem)',
};

export interface WorkflowScheduleLanesProps {
  readonly lanes: readonly ScheduleLane[];
  readonly view: 'day' | 'week';
  readonly range: ScheduleLaneRange;
  /** Epoch milliseconds. */
  readonly now: number;
  readonly locale?: string;
  /**
   * Fetches older runs, shown while a past fire has no run loaded. Omitted
   * when there is nothing older to load.
   */
  readonly onLoadEarlier?: () => void;
  readonly loadingEarlier?: boolean;
}

const LEGEND: readonly {
  readonly tone: ScheduleLaneMarkTone | 'now';
  readonly label: string;
}[] = [
  { tone: 'success', label: 'Succeeded' },
  { tone: 'failure', label: 'Failed' },
  { tone: 'no-record', label: 'No record' },
  { tone: 'upcoming', label: 'Upcoming' },
  { tone: 'now', label: 'Now' },
];

/** Legend entries for the rarer looks, shown only while a lane draws them. */
const EXTRA_LEGEND: readonly {
  readonly tone: ScheduleLaneMarkTone;
  readonly label: string;
}[] = [
  { tone: 'running', label: 'Running' },
  { tone: 'missed', label: 'Missed' },
  { tone: 'neutral', label: 'Skipped or canceled' },
  { tone: 'paused', label: 'Off' },
];

/**
 * The Schedule tab's Day and Week view (Workflows UX overhaul): one lane per
 * schedule with its fires as marks along a time track, grouped as the
 * Library groups. It is a list, not a table. A lane's name opens the
 * schedule and speaks its summary; marks are pointer targets.
 */
export function WorkflowScheduleLanes({
  lanes,
  view,
  range,
  now,
  locale,
  onLoadEarlier,
  loadingEarlier = false,
}: WorkflowScheduleLanesProps): JSX.Element {
  const groups = useMemo(() => groupScheduleLanes(lanes), [lanes]);
  const axis = useMemo(
    () => scheduleLaneAxis(view, range, now, locale),
    [locale, now, range, view],
  );
  const lone = groups.length <= 1;
  const showNow = laneRangeHolds(range, now);
  const nowLeft = `${String(laneFraction(now, range) * 100)}%`;
  const noRecord = lanesHaveNoRecord(lanes);
  const drawn = useMemo(
    () =>
      new Set(lanes.flatMap((lane) => lane.marks.map((mark) => mark.state))),
    [lanes],
  );
  const legend = [
    ...LEGEND,
    ...EXTRA_LEGEND.filter((entry) => drawn.has(entry.tone)),
  ];
  return (
    <div className="flex flex-col gap-3" data-testid="workflows-schedule-lanes">
      <Surface variant="outline" corner="16" className="overflow-hidden">
        {/* The card fill, as a table card has under its header band. */}
        <Surface variant="panel">
          <div className="@container/lanes relative">
            <Surface variant="well" boundary="bottom">
              <div className="flex h-8 items-center text-xs font-medium fg-secondary">
                <span className="shrink-0 px-3" style={NAME_COLUMN_STYLE}>
                  Workflow
                </span>
                <span className="relative h-full min-w-0 flex-1">
                  {axis.map((label) => (
                    <span
                      key={label.key}
                      className={`absolute top-1/2 -translate-y-1/2 whitespace-nowrap pl-1.5 tabular-nums ${label.current ? 'fg-primary' : ''}`}
                      style={{ left: `${String(label.at * 100)}%` }}
                    >
                      {label.label}
                    </span>
                  ))}
                </span>
                <span className="hidden w-44 shrink-0 px-3 @4xl/lanes:block">
                  Next run
                </span>
              </div>
            </Surface>
            <ul aria-label="Schedules" className="flex flex-col">
              {groups.map(({ group, lanes: groupLanes }, groupIndex) => (
                <li key={group.key} className="flex flex-col">
                  {groupIndex > 0 ? <Divider aria-hidden /> : null}
                  {lone ? null : (
                    <div
                      className="flex h-9 items-center px-3"
                      data-testid="workflows-schedule-lanes-group"
                      data-group-key={group.key}
                    >
                      <WorkflowLibraryGroupTitle group={group} />
                    </div>
                  )}
                  <ul className="flex flex-col">
                    {groupLanes.map((lane, laneIndex) => (
                      <li key={lane.key} className="flex flex-col">
                        {laneIndex > 0 || !lone ? (
                          <Divider aria-hidden />
                        ) : null}
                        <ScheduleLaneRow
                          lane={lane}
                          view={view}
                          range={range}
                          axis={axis}
                        />
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
            {showNow ? (
              // One line down through every lane, over the tracks only.
              <div
                className="pointer-events-none absolute inset-y-0 right-0 @4xl/lanes:right-44"
                style={{ left: NAME_COLUMN_STYLE.width }}
                data-testid="workflows-schedule-lanes-now"
              >
                <CalendarNowMark
                  left={nowLeft}
                  testId="automations-calendar-now-indicator"
                />
                <span
                  className="absolute top-10 whitespace-nowrap pl-2 text-2xs tabular-nums fg-destructive-strong"
                  style={{ left: nowLeft }}
                >
                  {formatRunClock(now, locale)}
                </span>
              </div>
            ) : null}
          </div>
        </Surface>
      </Surface>
      <div className="flex flex-wrap items-center gap-4 text-xs fg-tertiary">
        {legend.map((entry) => (
          <span key={entry.label} className="flex items-center gap-1.5">
            <ScheduleLaneLegendSwatch tone={entry.tone} />
            {entry.label}
          </span>
        ))}
        {noRecord && onLoadEarlier ? (
          <Button
            variant="ghost"
            size="compact"
            disabled={loadingEarlier}
            aria-busy={loadingEarlier}
            data-testid="workflows-schedule-load-earlier"
            onClick={onLoadEarlier}
          >
            Load earlier results
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** One schedule: its name and cadence, its track, its next run. */
function ScheduleLaneRow({
  lane,
  view,
  range,
  axis,
}: {
  readonly lane: ScheduleLane;
  readonly view: 'day' | 'week';
  readonly range: ScheduleLaneRange;
  readonly axis: readonly ScheduleLaneAxisLabel[];
}): JSX.Element {
  const name = (
    <span className="flex min-w-0 flex-col gap-0.5 text-left">
      <span
        className={`text-pretty ${lane.off ? 'fg-tertiary' : 'fg-primary'} ${REPLAY_MASK_CLASS}`}
        data-testid="workflows-schedule-lane-name"
      >
        {lane.name}
      </span>
      <span className="text-pretty text-xs fg-tertiary">{lane.cadence}</span>
    </span>
  );
  return (
    <div
      className="flex min-h-12 items-stretch"
      data-testid="workflows-schedule-lane"
      data-lane-key={lane.key}
      data-lane-off={lane.off ? 'true' : undefined}
    >
      <div
        className="flex shrink-0 items-center px-3 py-2"
        style={NAME_COLUMN_STYLE}
      >
        {lane.onOpen ? (
          <Button
            variant="link"
            onClick={lane.onOpen}
            aria-label={`${lane.name}. ${lane.summary}`}
            data-testid="workflows-schedule-lane-open"
          >
            {name}
          </Button>
        ) : (
          name
        )}
      </div>
      <div className="relative min-w-0 flex-1">
        {axis.map((label) => (
          <span
            key={label.key}
            className="absolute inset-y-0 flex"
            style={{ left: `${String(label.at * 100)}%` }}
          >
            <Divider orientation="vertical" aria-hidden />
          </span>
        ))}
        {lane.marks.map((mark) => (
          <PlacedMark key={mark.key} mark={mark} view={view} range={range} />
        ))}
      </div>
      <div className="hidden w-44 shrink-0 items-center px-3 text-xs tabular-nums fg-secondary @4xl/lanes:flex">
        {lane.nextRunLabel === undefined ? (
          <span className="fg-quaternary">—</span>
        ) : lane.nextRunTone === 'attention' ? (
          <StatusLabel tone="attention">{lane.nextRunLabel}</StatusLabel>
        ) : (
          lane.nextRunLabel
        )}
      </div>
    </div>
  );
}

/** A mark at its fire's share of the range; a band spans first to last. */
function PlacedMark({
  mark,
  view,
  range,
}: {
  readonly mark: ScheduleLaneMarkData;
  readonly view: 'day' | 'week';
  readonly range: ScheduleLaneRange;
}): JSX.Element {
  const start = laneFraction(mark.at, range);
  const band = mark.count > 1 && mark.endsAt > mark.at;
  const width = band ? laneFraction(mark.endsAt, range) - start : 0;
  return (
    <span
      className={`absolute top-1/2 flex -translate-y-1/2 ${band ? '' : '-translate-x-1/2'}`}
      style={{
        left: `${String(start * 100)}%`,
        ...(band
          ? {
              width: `${String(width * 100)}%`,
              minWidth: view === 'day' ? '3px' : '2px',
            }
          : {}),
      }}
    >
      <HoverCard
        content={mark.hoverLabel}
        deferUntilInteraction
        triggerWrapperClassName="flex w-full"
        surfaceClassName="w-max max-w-80"
        surfacePadding="compact"
      >
        <ScheduleLaneMark
          tone={mark.state}
          density={view}
          band={band}
          attributes={mark.attributes}
          {...(mark.onSelect ? { onClick: mark.onSelect } : {})}
        />
      </HoverCard>
    </span>
  );
}
