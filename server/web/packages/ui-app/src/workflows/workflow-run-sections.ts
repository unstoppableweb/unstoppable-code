import {
  WORKFLOW_RUN_STARTER_LABELS,
  WORKFLOW_RUN_STATUS_LABELS,
  isActiveWorkflowRunStatus,
  type WorkflowRunRow,
  type WorkflowRunStarter,
  type WorkflowRunStatus,
} from './workflow-run-model';
import { formatRunDuration } from './workflow-time';

/**
 * The page-level Runs list in two parts (Workflows UX overhaul): what is
 * active now, and a day-by-day history that folds repeated runs of one
 * workflow into one row. Pure, so both hosts and tests build the same
 * sections from the same rows.
 */

export interface WorkflowRunSplit {
  /** Queued, running, waiting or watching, newest first. */
  readonly active: readonly WorkflowRunRow[];
  /** Every other row, newest first. */
  readonly history: readonly WorkflowRunRow[];
}

function newestFirst(a: WorkflowRunRow, b: WorkflowRunRow): number {
  const startedA = a.startedAt ?? Number.NEGATIVE_INFINITY;
  const startedB = b.startedAt ?? Number.NEGATIVE_INFINITY;
  if (startedA !== startedB) return startedB - startedA;
  return a.key.localeCompare(b.key);
}

/** Splits rows into the Active section and the history. */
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

/**
 * What folds runs together within a day: the Library row the run belongs
 * to, or else its kind and name.
 */
export function workflowRunFoldKey(row: WorkflowRunRow): string {
  return row.libraryRowKey ?? `${row.kind}:${row.name}`;
}

/** A history row: one run, or two or more runs of one workflow folded. */
export type WorkflowRunHistoryEntry =
  | {
      readonly kind: 'single';
      readonly key: string;
      readonly row: WorkflowRunRow;
    }
  | {
      readonly kind: 'folded';
      /** Unique in the page: the day and the fold key. */
      readonly key: string;
      /** Newest first. */
      readonly rows: readonly WorkflowRunRow[];
    };

export interface WorkflowRunHistoryDay {
  /** The local day, `YYYY-MM-DD`. */
  readonly key: string;
  /** Local midnight that starts the day, epoch milliseconds. */
  readonly dayStart: number;
  /** Ordered by their newest run, newest first. */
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

/** How a run ended, as the outcome strip and the counts read it. */
export type WorkflowRunOutcome = 'success' | 'failure' | 'neutral';

/**
 * How a row's run ended: a Bot mode stop waits on the person, so it is
 * neither a success nor a failure in the strip and counts.
 */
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

/**
 * The history in sections by the local day each run started, newest day
 * first. Within a day, runs that share a fold key become one folded row
 * when there are two or more. Rows are expected newest first, as
 * `splitWorkflowRunRows` returns them. A row with no start time files under
 * the day it ended, or today.
 */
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
      // Rows arrive newest first, so each group's first row is its newest
      // and the groups already stand in the order of their newest run.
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

/** The folded row holding a run, so a linked run can open it. */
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

/** `1 run`, `8 runs`. */
export function describeRunCount(count: number): string {
  return count === 1 ? '1 run' : `${String(count)} runs`;
}

/** How each run of a folded row ended, oldest first, for its strip. */
export function foldedRunOutcomes(
  rows: readonly WorkflowRunRow[],
): readonly WorkflowRunOutcome[] {
  return [...rows].reverse().map(workflowRunRowOutcome);
}

/** A folded row's count text: failures out of runs, or the runs alone. */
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

/** The strip's spoken summary: `1 failed of 8 runs`, `8 runs`. */
export function describeFoldedOutcomes(
  rows: readonly WorkflowRunRow[],
): string {
  const { runs, failed } = foldedRunCounts(rows);
  return failed > 0
    ? `${String(failed)} failed of ${describeRunCount(runs)}`
    : describeRunCount(runs);
}

/**
 * The median time the runs that have one took, as a duration label; empty
 * when none has both a start and an end.
 */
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

/**
 * Who started a folded row's runs: up to two distinct labels, most common
 * first (ties keep the newest run's first), then `+{k}` for the rest.
 */
export function summarizeRunStarters(rows: readonly WorkflowRunRow[]): string {
  const counts = new Map<WorkflowRunStarter, number>();
  for (const row of rows) {
    if (row.starter !== undefined)
      counts.set(row.starter, (counts.get(row.starter) ?? 0) + 1);
  }
  // A Map keeps insertion order, the newest run's first, which the stable
  // sort keeps for ties.
  const starters = [...counts.entries()]
    .sort(([, a], [, b]) => b - a)
    .map(([starter]) => WORKFLOW_RUN_STARTER_LABELS[starter]);
  const shown = starters.slice(0, 2).join(', ');
  const rest = starters.length - 2;
  return rest > 0 ? `${shown} +${String(rest)}` : shown;
}

/**
 * The Active table's State cell: the status label, then how long the run
 * has gone on in whole minutes: `Running · 50m`, `Waiting for you · 3m`,
 * `Running · 1h 12m`. The cell moves on with the minute clock, so it never
 * shows seconds. A run with no start time, or under a minute old, shows its
 * status alone.
 */
export function describeActiveRunState(
  row: WorkflowRunRow,
  now: number,
): string {
  const label = WORKFLOW_RUN_STATUS_LABELS[row.status];
  if (row.startedAt === undefined) return label;
  const minutes = Math.floor(Math.max(0, now - row.startedAt) / 60_000);
  if (minutes < 1) return label;
  // Under half an hour `formatRunDuration` adds seconds; whole minutes read
  // the same as its longer labels.
  const elapsed =
    minutes < 30 ? `${String(minutes)}m` : formatRunDuration(minutes * 60_000);
  return `${label} · ${elapsed}`;
}
