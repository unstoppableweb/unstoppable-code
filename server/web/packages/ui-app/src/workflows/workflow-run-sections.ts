import {
  WORKFLOW_RUN_STATUS_LABELS,
  isActiveWorkflowRunStatus,
  workflowRunStarterLabel,
  type WorkflowRunRow,
  type WorkflowRunStarter,
  type WorkflowRunStatus,
} from './workflow-run-model';
import { formatRunDuration } from './workflow-time';

export interface WorkflowRunSplit {
  readonly active: readonly WorkflowRunRow[];
  readonly history: readonly WorkflowRunRow[];
}

function newestFirst(a: WorkflowRunRow, b: WorkflowRunRow): number {
  const startedA = a.startedAt ?? Number.NEGATIVE_INFINITY;
  const startedB = b.startedAt ?? Number.NEGATIVE_INFINITY;
  if (startedA !== startedB) return startedB - startedA;
  return a.key.localeCompare(b.key);
}

export function splitWorkflowRunRows(
  rows: readonly WorkflowRunRow[],
): WorkflowRunSplit {
  const active: WorkflowRunRow[] = [];
  const history: WorkflowRunRow[] = [];
  for (const row of rows) {
    if (isActiveWorkflowRunStatus(row.status)) active.push(row);
    else history.push(row);
  }
  return {
    active: active.sort(newestFirst),
    history: history.sort(newestFirst),
  };
}

export function workflowRunFoldKey(row: WorkflowRunRow): string {
  return row.libraryRowKey ?? `${row.kind}:${row.name}`;
}

export type WorkflowRunHistoryEntry =
  | {
      readonly kind: 'single';
      readonly key: string;
      readonly row: WorkflowRunRow;
    }
  | {
      readonly kind: 'folded';
      readonly key: string;
      readonly rows: readonly WorkflowRunRow[];
    };

export interface WorkflowRunHistoryDay {
  readonly key: string;
  readonly dayStart: number;
  readonly entries: readonly WorkflowRunHistoryEntry[];
  readonly runCount: number;
  readonly failedCount: number;
}

function startOfLocalDay(timestamp: number): number {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function dayKey(dayStart: number): string {
  const date = new Date(dayStart);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${String(date.getFullYear())}-${month}-${day}`;
}

export type WorkflowRunOutcome = 'success' | 'failure' | 'neutral';

export function workflowRunRowOutcome(row: WorkflowRunRow): WorkflowRunOutcome {
  return row.attention?.kind === 'bot-mode'
    ? 'neutral'
    : workflowRunOutcome(row.status);
}

export function workflowRunOutcome(
  status: WorkflowRunStatus,
): WorkflowRunOutcome {
  switch (status) {
    case 'success':
    case 'fired':
      return 'success';
    case 'failure':
    case 'delivery-failed':
      return 'failure';
    default:
      return 'neutral';
  }
}

export function sectionWorkflowRunHistory(
  history: readonly WorkflowRunRow[],
  now: number,
): readonly WorkflowRunHistoryDay[] {
  const days = new Map<number, WorkflowRunRow[]>();
  for (const row of history) {
    const dayStart = startOfLocalDay(row.startedAt ?? row.endedAt ?? now);
    const rows = days.get(dayStart);
    if (rows) rows.push(row);
    else days.set(dayStart, [row]);
  }
  return [...days.entries()]
    .sort(([a], [b]) => b - a)
    .map(([dayStart, rows]): WorkflowRunHistoryDay => {
      const key = dayKey(dayStart);
      const groups = new Map<string, WorkflowRunRow[]>();
      for (const row of rows) {
        const fold = workflowRunFoldKey(row);
        const group = groups.get(fold);
        if (group) group.push(row);
        else groups.set(fold, [row]);
      }
      const entries = [...groups.entries()].map(
        ([fold, group]): WorkflowRunHistoryEntry => {
          const [first] = group;
          return group.length === 1 && first !== undefined
            ? { kind: 'single', key: first.key, row: first }
            : { kind: 'folded', key: `${key}:${fold}`, rows: group };
        },
      );
      return {
        key,
        dayStart,
        entries,
        runCount: rows.length,
        failedCount: rows.filter(
          (row) => workflowRunRowOutcome(row) === 'failure',
        ).length,
      };
    });
}

export function workflowRunFoldHolding(
  days: readonly WorkflowRunHistoryDay[],
  runKey: string,
): string | undefined {
  for (const day of days) {
    for (const entry of day.entries) {
      if (
        entry.kind === 'folded' &&
        entry.rows.some((row) => row.key === runKey)
      ) {
        return entry.key;
      }
    }
  }
  return undefined;
}

export function describeRunCount(count: number): string {
  return count === 1 ? '1 run' : `${String(count)} runs`;
}

export function foldedRunOutcomes(
  rows: readonly WorkflowRunRow[],
): readonly WorkflowRunOutcome[] {
  return [...rows].reverse().map(workflowRunRowOutcome);
}

export function foldedRunCounts(rows: readonly WorkflowRunRow[]): {
  readonly runs: number;
  readonly failed: number;
} {
  return {
    runs: rows.length,
    failed: rows.filter((row) => workflowRunRowOutcome(row) === 'failure')
      .length,
  };
}

export function describeFoldedOutcomes(
  rows: readonly WorkflowRunRow[],
): string {
  const { runs, failed } = foldedRunCounts(rows);
  return failed > 0
    ? `${String(failed)} failed of ${describeRunCount(runs)}`
    : describeRunCount(runs);
}

export function medianRunDuration(rows: readonly WorkflowRunRow[]): string {
  const durations = rows
    .flatMap((row) =>
      row.startedAt !== undefined &&
      row.endedAt !== undefined &&
      row.endedAt >= row.startedAt
        ? [row.endedAt - row.startedAt]
        : [],
    )
    .sort((a, b) => a - b);
  if (durations.length === 0) return '';
  const middle = Math.floor(durations.length / 2);
  const median =
    durations.length % 2 === 1
      ? (durations[middle] ?? 0)
      : ((durations[middle - 1] ?? 0) + (durations[middle] ?? 0)) / 2;
  return formatRunDuration(median);
}

export function summarizeRunStarters(
  rows: readonly WorkflowRunRow[],
  botsOn: boolean,
): string {
  const counts = new Map<WorkflowRunStarter, number>();
  for (const row of rows) {
    if (row.starter !== undefined)
      counts.set(row.starter, (counts.get(row.starter) ?? 0) + 1);
  }
  const starters = [...counts.entries()]
    .sort(([, a], [, b]) => b - a)
    .map(([starter]) => workflowRunStarterLabel(starter, botsOn));
  const shown = starters.slice(0, 2).join(', ');
  const rest = starters.length - 2;
  return rest > 0 ? `${shown} +${String(rest)}` : shown;
}

export function describeActiveRunState(
  row: WorkflowRunRow,
  now: number,
): string {
  const label = WORKFLOW_RUN_STATUS_LABELS[row.status];
  if (row.startedAt === undefined) return label;
  const minutes = Math.floor(Math.max(0, now - row.startedAt) / 60_000);
  if (minutes < 1) return label;
  const elapsed =
    minutes < 30 ? `${String(minutes)}m` : formatRunDuration(minutes * 60_000);
  return `${label} · ${elapsed}`;
}
