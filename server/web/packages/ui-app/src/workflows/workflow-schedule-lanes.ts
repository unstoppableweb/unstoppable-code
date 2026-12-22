import {
  libraryGroupOfRunsIn,
  type WorkflowLibraryGroup,
  type WorkflowLibraryRunsIn,
} from './workflow-library-model';

/**
 * The Schedule tab's Day and Week lanes (Workflows UX overhaul): one lane
 * per schedule, its fires as marks along a time track. The host turns its
 * calendar events into this plain data, so the view needs nothing from the
 * desktop. Pure, so positions and order are tested.
 */

/** How a mark looks: a run's outcome, or a predicted fire. */
export type ScheduleLaneMarkState =
  | 'success'
  | 'failure'
  | 'running'
  | 'missed'
  | 'neutral'
  /** A predicted fire in the past with no run loaded: never a success. */
  | 'no-record'
  /** A predicted fire in the future, schedule on. */
  | 'upcoming'
  /** A predicted fire of a schedule that is off. */
  | 'paused';

export interface ScheduleLaneMark {
  /** Stable within the lane. */
  readonly key: string;
  /** The first fire, epoch milliseconds. */
  readonly at: number;
  /** The last fire; equals `at` for one fire. */
  readonly endsAt: number;
  readonly state: ScheduleLaneMarkState;
  /** Fires in the mark (one bucket), at least 1. */
  readonly count: number;
  /** The hover card's text: the time or range, the name, the count. */
  readonly hoverLabel: string;
  /** The calendar's `data-*` hooks, kept on the mark. */
  readonly attributes: Readonly<
    Record<`data-${string}`, string | number | boolean | undefined>
  >;
  /** What a click does; a mark without it is not clickable. */
  readonly onSelect?: () => void;
}

export interface ScheduleLane {
  /** Stable in the list: the schedule's id. */
  readonly key: string;
  readonly name: string;
  /** The schedule in words, or `Deleted` for runs of a deleted schedule. */
  readonly cadence: string;
  /** `formatNextRun`, the waiting label, or `Off`; absent with none. */
  readonly nextRunLabel?: string;
  /**
   * `attention` when the label is a wait the person must act on, such as a
   * schedule held until its AI Credits return (CAN-5727).
   */
  readonly nextRunTone?: 'attention';
  /** For ordering: the next fire, epoch milliseconds. */
  readonly nextRunAt?: number;
  /** The schedule is off: its name dims and it sorts last. */
  readonly off: boolean;
  /** Where it runs, for its group; unknown files under Other schedules. */
  readonly runsIn?: WorkflowLibraryRunsIn;
  readonly marks: readonly ScheduleLaneMark[];
  /** Spoken on the name button: `8 runs, 1 failed. Next run today, 11:15 PM.` */
  readonly summary: string;
  /** Opens the schedule for editing; a deleted schedule has none. */
  readonly onOpen?: () => void;
}

export interface ScheduleLaneGroup {
  readonly group: WorkflowLibraryGroup;
  readonly lanes: readonly ScheduleLane[];
}

/** Soonest next run first, off lanes last, then by name. */
function compareLanes(a: ScheduleLane, b: ScheduleLane): number {
  if (a.off !== b.off) return a.off ? 1 : -1;
  const nextA = a.nextRunAt ?? Number.POSITIVE_INFINITY;
  const nextB = b.nextRunAt ?? Number.POSITIVE_INFINITY;
  if (nextA !== nextB) return nextA - nextB;
  return a.name.localeCompare(b.name);
}

/**
 * Lanes in the Library's groups, ordered by each group's soonest next run,
 * lanes inside a group by next run with off lanes last. Groups do not
 * collapse here.
 */
export function groupScheduleLanes(
  lanes: readonly ScheduleLane[],
): readonly ScheduleLaneGroup[] {
  const placed = new Map<
    string,
    { group: WorkflowLibraryGroup; lanes: ScheduleLane[] }
  >();
  for (const lane of lanes) {
    const group = libraryGroupOfRunsIn(lane.runsIn);
    const known = placed.get(group.key);
    if (known) known.lanes.push(lane);
    else placed.set(group.key, { group, lanes: [lane] });
  }
  const groups = [...placed.values()].map(({ group, lanes: groupLanes }) => ({
    group,
    lanes: [...groupLanes].sort(compareLanes),
  }));
  const soonest = (entry: ScheduleLaneGroup): number => {
    const first = entry.lanes.find((lane) => !lane.off);
    return first?.nextRunAt ?? Number.POSITIVE_INFINITY;
  };
  return groups.sort((a, b) => {
    const diff = soonest(a) - soonest(b);
    if (diff !== 0) return diff;
    return (a.lanes[0]?.name ?? '').localeCompare(b.lanes[0]?.name ?? '');
  });
}

export interface ScheduleLaneRange {
  readonly start: number;
  readonly end: number;
}

/** A time's share of the range, clamped to 0–1. */
export function laneFraction(at: number, range: ScheduleLaneRange): number {
  const span = range.end - range.start;
  if (span <= 0) return 0;
  return Math.min(1, Math.max(0, (at - range.start) / span));
}

/** Whether the range includes `now`, so the now line draws. */
export function laneRangeHolds(range: ScheduleLaneRange, now: number): boolean {
  return now >= range.start && now < range.end;
}

/**
 * A lane's spoken summary: its runs in the range, the failures among them,
 * then the next run: `8 runs, 1 failed. Next run today, 11:15 PM.` A lane
 * that is off says so instead of a next run.
 */
export function describeLaneSummary(
  runs: number,
  failed: number,
  next: { readonly label: string } | 'off' | undefined,
): string {
  const runText = runs === 1 ? '1 run' : `${String(runs)} runs`;
  const counts =
    failed > 0 ? `${runText}, ${String(failed)} failed.` : `${runText}.`;
  if (next === 'off') return `${counts} Off.`;
  if (next === undefined) return counts;
  // `Today, 9:00 AM` reads `today` mid-sentence; a weekday keeps its capital.
  const label = /^(Today|Tomorrow)\b/.test(next.label)
    ? `${next.label.charAt(0).toLowerCase()}${next.label.slice(1)}`
    : next.label;
  return `${counts} Next run ${label}.`;
}

/** Whether any mark is a past fire with no run loaded. */
export function lanesHaveNoRecord(lanes: readonly ScheduleLane[]): boolean {
  return lanes.some((lane) =>
    lane.marks.some((mark) => mark.state === 'no-record'),
  );
}
