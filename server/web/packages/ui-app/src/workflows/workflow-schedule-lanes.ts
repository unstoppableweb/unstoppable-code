import {
  libraryGroupOfRunsIn,
  type WorkflowLibraryGroup,
  type WorkflowLibraryRunsIn,
} from './workflow-library-model';

export type ScheduleLaneMarkState =
  | 'success'
  | 'failure'
  | 'running'
  | 'missed'
  | 'neutral'
  | 'no-record'
  | 'upcoming'
  | 'paused';

export interface ScheduleLaneMark {
  readonly key: string;
  readonly at: number;
  readonly endsAt: number;
  readonly state: ScheduleLaneMarkState;
  readonly count: number;
  readonly hoverLabel: string;
  readonly attributes: Readonly<
    Record<`data-${string}`, string | number | boolean | undefined>
  >;
  readonly onSelect?: () => void;
}

export interface ScheduleLane {
  readonly key: string;
  readonly name: string;
  readonly cadence: string;
  readonly nextRunLabel?: string;
  readonly nextRunTone?: 'attention';
  readonly nextRunAt?: number;
  readonly off: boolean;
  readonly runsIn?: WorkflowLibraryRunsIn;
  readonly marks: readonly ScheduleLaneMark[];
  readonly summary: string;
  readonly onOpen?: () => void;
}

export interface ScheduleLaneGroup {
  readonly group: WorkflowLibraryGroup;
  readonly lanes: readonly ScheduleLane[];
}

function compareLanes(a: ScheduleLane, b: ScheduleLane): number {
  if (a.off !== b.off) return a.off ? 1 : -1;
  const nextA = a.nextRunAt ?? Number.POSITIVE_INFINITY;
  const nextB = b.nextRunAt ?? Number.POSITIVE_INFINITY;
  if (nextA !== nextB) return nextA - nextB;
  return a.name.localeCompare(b.name);
}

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

export function laneFraction(at: number, range: ScheduleLaneRange): number {
  const span = range.end - range.start;
  if (span <= 0) return 0;
  return Math.min(1, Math.max(0, (at - range.start) / span));
}

export function laneRangeHolds(range: ScheduleLaneRange, now: number): boolean {
  return now >= range.start && now < range.end;
}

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
  const label = /^(Today|Tomorrow)\b/.test(next.label)
    ? `${next.label.charAt(0).toLowerCase()}${next.label.slice(1)}`
    : next.label;
  return `${counts} Next run ${label}.`;
}

export function lanesHaveNoRecord(lanes: readonly ScheduleLane[]): boolean {
  return lanes.some((lane) =>
    lane.marks.some((mark) => mark.state === 'no-record'),
  );
}
