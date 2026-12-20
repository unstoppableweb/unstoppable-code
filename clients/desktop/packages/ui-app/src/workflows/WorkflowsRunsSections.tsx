'use client';

import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import {
  Button,
  Count,
  DataTableBody,
  DataTableCell,
  DataTableFrame,
  DataTableHead,
  DataTableHeaderCell,
  DataTableRow,
  DisclosureChevron,
  Heading,
  RunOutcomeStrip,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  WORKFLOW_RUN_STARTER_LABELS,
  workflowRunStatusLabel,
  workflowRunDurationLabel,
  workflowRunWhereLabel,
  type WorkflowRunAction,
  type WorkflowRunRow,
} from './workflow-run-model';
import {
  describeActiveRunState,
  describeFoldedOutcomes,
  describeRunCount,
  foldedRunCounts,
  foldedRunOutcomes,
  medianRunDuration,
  sectionWorkflowRunHistory,
  splitWorkflowRunRows,
  summarizeRunStarters,
  workflowRunFoldHolding,
  type WorkflowRunHistoryDay,
  type WorkflowRunHistoryEntry,
} from './workflow-run-sections';
import {
  formatRunClock,
  formatRunDay,
  formatRunStarted,
} from './workflow-time';
import { WorkflowRunStatusGlyph, WorkflowRunTableRow } from './WorkflowsRuns';

/** History rows drawn before Load more reveals the next batch. */
const HISTORY_RENDER_BATCH = 100;
/** Runs a folded row shows before its `Show {n} more`. */
const FOLDED_CHILD_LIMIT = 50;

export interface WorkflowsRunsSectionsProps {
  /** Filtered by the host's search and filters; sections are built here. */
  readonly rows: readonly WorkflowRunRow[];
  /** Epoch milliseconds, so times are stable within a render. */
  readonly now: number;
  readonly locale?: string;
  /** Opens a row's result. Only called for rows whose result is available. */
  readonly onOpen: (row: WorkflowRunRow) => void;
  readonly onAction: (row: WorkflowRunRow, action: WorkflowRunAction) => void;
  readonly busyKeys?: ReadonlySet<string>;
  readonly hasMore?: boolean;
  readonly loadingMore?: boolean;
  readonly onLoadMore?: () => void;
  /** The run a chat linked to: its folded row opens and the run is marked. */
  readonly highlightKey?: string | null;
  /** Sets the status filter to Failed; omitted while it is already on. */
  readonly onShowFailedOnly?: () => void;
}

/**
 * The page-level Runs list in sections (Workflows UX overhaul): Active,
 * then one table per day, newest first, where repeated runs of a workflow
 * fold into one row.
 */
export function WorkflowsRunsSections({
  rows,
  now,
  locale,
  onOpen,
  onAction,
  busyKeys,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  highlightKey = null,
  onShowFailedOnly,
}: WorkflowsRunsSectionsProps): JSX.Element {
  const { active, history } = useMemo(() => splitWorkflowRunRows(rows), [rows]);
  const days = useMemo(
    () => sectionWorkflowRunHistory(history, now),
    [history, now],
  );
  // One expanded output and the open folds, across every table.
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [openFolds, setOpenFolds] = useState<ReadonlySet<string>>(new Set());
  const [childLimits, setChildLimits] = useState<
    Readonly<Record<string, number>>
  >({});
  const [renderLimit, setRenderLimit] = useState(HISTORY_RENDER_BATCH);

  // A linked run opens the folded row that holds it.
  const highlightFold =
    highlightKey === null
      ? undefined
      : workflowRunFoldHolding(days, highlightKey);
  // Its position in the fold, so a run past the first 50 is drawn too.
  const highlightChildIndex = useMemo(() => {
    if (highlightFold === undefined || highlightKey === null) return -1;
    for (const day of days) {
      for (const entry of day.entries) {
        if (entry.kind === 'folded' && entry.key === highlightFold)
          return entry.rows.findIndex((row) => row.key === highlightKey);
      }
    }
    return -1;
  }, [days, highlightFold, highlightKey]);
  // Once per linked run, so a fold the person collapses afterwards stays
  // collapsed even as new runs shift the run's position in it.
  const revealedRef = useRef<string | null>(null);
  useEffect(() => {
    if (highlightFold === undefined || highlightKey === null) {
      if (highlightKey === null) revealedRef.current = null;
      return;
    }
    if (revealedRef.current === highlightKey) return;
    revealedRef.current = highlightKey;
    setOpenFolds((current) =>
      current.has(highlightFold)
        ? current
        : new Set(current).add(highlightFold),
    );
    setChildLimits((current) =>
      (current[highlightFold] ?? FOLDED_CHILD_LIMIT) > highlightChildIndex
        ? current
        : { ...current, [highlightFold]: highlightChildIndex + 1 },
    );
  }, [highlightChildIndex, highlightFold, highlightKey]);

  const activate = (row: WorkflowRunRow): void => {
    if (row.result.available) {
      onOpen(row);
      return;
    }
    if (row.output !== undefined) {
      setExpandedKey((current) => (current === row.key ? null : row.key));
    }
  };
  const toggleFold = (key: string): void => {
    setOpenFolds((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  // The history draws a batch of rows; a linked run's row is always drawn.
  const entryCount = days.reduce((sum, day) => sum + day.entries.length, 0);
  const highlightEntry = useMemo(() => {
    if (highlightKey === null) return -1;
    let index = 0;
    for (const day of days) {
      for (const entry of day.entries) {
        if (
          entry.kind === 'single'
            ? entry.row.key === highlightKey
            : entry.rows.some((row) => row.key === highlightKey)
        )
          return index;
        index += 1;
      }
    }
    return -1;
  }, [days, highlightKey]);
  const limit = Math.max(renderLimit, highlightEntry + 1);
  const hiddenLoaded = entryCount - Math.min(entryCount, limit);
  let budget = limit;
  const shownDays: WorkflowRunHistoryDay[] = [];
  for (const day of days) {
    if (budget <= 0) break;
    const entries = day.entries.slice(0, budget);
    budget -= entries.length;
    shownDays.push({ ...day, entries });
  }

  const rowProps = {
    now,
    locale,
    onActivate: activate,
    onAction,
    cancelAsIcon: true,
    wrapName: true,
  };

  return (
    <div className="flex flex-col gap-6" data-testid="workflows-runs-table">
      {active.length > 0 ? (
        <section
          className="flex flex-col gap-2"
          data-testid="workflows-runs-active"
        >
          <div className="flex min-h-8 items-center gap-2">
            <Heading level={2} variant="title">
              Active
            </Heading>
            <Count value={active.length} />
          </div>
          <DataTableFrame
            layout="fixed"
            breakpoints="container"
            minWidth="20rem"
            caption="Active runs"
          >
            <DataTableHead>
              <DataTableHeaderCell minWidth="14rem">Run</DataTableHeaderCell>
              <DataTableHeaderCell width="20rem" showFrom="lg">
                Started by
              </DataTableHeaderCell>
              <DataTableHeaderCell width="8rem" showFrom="md">
                Started
              </DataTableHeaderCell>
              <DataTableHeaderCell width="11rem" showFrom="sm">
                State
              </DataTableHeaderCell>
              <DataTableHeaderCell width="8rem" align="right" labelHidden>
                Actions
              </DataTableHeaderCell>
            </DataTableHead>
            <DataTableBody>
              {active.map((row) => (
                <WorkflowRunTableRow
                  key={row.key}
                  row={row}
                  busy={busyKeys?.has(row.key) === true}
                  highlighted={highlightKey === row.key}
                  expanded={expandedKey === row.key}
                  {...rowProps}
                >
                  <DataTableCell
                    overflow="truncate"
                    showFrom="lg"
                    replay="mask"
                  >
                    {[
                      row.starter
                        ? WORKFLOW_RUN_STARTER_LABELS[row.starter]
                        : '',
                      workflowRunWhereLabel(row),
                    ]
                      .filter((part) => part !== '')
                      .join(' · ')}
                  </DataTableCell>
                  <DataTableCell overflow="truncate" showFrom="md">
                    {row.startedAt === undefined
                      ? ''
                      : formatRunStarted(row.startedAt, now, locale)}
                  </DataTableCell>
                  <DataTableCell overflow="truncate" showFrom="sm">
                    <span className="tabular-nums">
                      {describeActiveRunState(row, now)}
                    </span>
                  </DataTableCell>
                </WorkflowRunTableRow>
              ))}
            </DataTableBody>
          </DataTableFrame>
        </section>
      ) : null}
      {shownDays.map((day) => (
        <section
          key={day.key}
          className="flex flex-col gap-2"
          data-testid="workflows-runs-day"
          data-day={day.key}
        >
          <div className="flex min-h-8 items-center justify-between gap-3">
            <Heading level={2} variant="title">
              {formatRunDay(day.dayStart, now, locale)}
            </Heading>
            <span
              className="flex shrink-0 items-center gap-2 text-xs tabular-nums fg-tertiary"
              data-testid="workflows-runs-day-summary"
            >
              <span>
                {describeRunCount(day.runCount)}
                {day.failedCount > 0 ? (
                  <>
                    {' · '}
                    <span className="fg-destructive-strong">
                      {`${String(day.failedCount)} failed`}
                    </span>
                  </>
                ) : null}
              </span>
              {day.failedCount > 0 && onShowFailedOnly ? (
                <Button
                  variant="link"
                  onClick={onShowFailedOnly}
                  data-testid="workflows-runs-show-failed"
                >
                  Show failed only
                </Button>
              ) : null}
            </span>
          </div>
          <DataTableFrame
            layout="fixed"
            breakpoints="container"
            minWidth="20rem"
            caption={`Runs, ${formatRunDay(day.dayStart, now, locale)}`}
          >
            <DataTableHead>
              <DataTableHeaderCell minWidth="14rem">
                Workflow
              </DataTableHeaderCell>
              <DataTableHeaderCell width="10rem" showFrom="lg">
                Started by
              </DataTableHeaderCell>
              <DataTableHeaderCell width="14rem" showFrom="sm">
                Outcome
              </DataTableHeaderCell>
              <DataTableHeaderCell width="7rem" showFrom="sm">
                Last run
              </DataTableHeaderCell>
              <DataTableHeaderCell width="7rem" showFrom="md">
                Typical time
              </DataTableHeaderCell>
              <DataTableHeaderCell width="8rem" align="right" labelHidden>
                Actions
              </DataTableHeaderCell>
            </DataTableHead>
            {day.entries.map((entry) => (
              <HistoryEntry
                key={entry.key}
                entry={entry}
                open={entry.kind === 'folded' && openFolds.has(entry.key)}
                childLimit={childLimits[entry.key] ?? FOLDED_CHILD_LIMIT}
                onToggle={(): void => toggleFold(entry.key)}
                onShowMoreChildren={(): void =>
                  setChildLimits((current) => ({
                    ...current,
                    [entry.key]:
                      (current[entry.key] ?? FOLDED_CHILD_LIMIT) +
                      FOLDED_CHILD_LIMIT,
                  }))
                }
                renderRun={(row, child): JSX.Element => (
                  <WorkflowRunTableRow
                    key={row.key}
                    row={row}
                    busy={busyKeys?.has(row.key) === true}
                    highlighted={highlightKey === row.key}
                    expanded={expandedKey === row.key}
                    tagLocal
                    {...(child
                      ? {
                          indented: true,
                          title:
                            row.startedAt === undefined
                              ? row.name
                              : formatRunStarted(row.startedAt, now, locale),
                        }
                      : {})}
                    {...rowProps}
                  >
                    <DataTableCell overflow="truncate" showFrom="lg">
                      {row.starter
                        ? WORKFLOW_RUN_STARTER_LABELS[row.starter]
                        : ''}
                    </DataTableCell>
                    <DataTableCell overflow="truncate" showFrom="sm">
                      {workflowRunStatusLabel(row.status, row.attention)}
                    </DataTableCell>
                    <DataTableCell overflow="truncate" showFrom="sm">
                      <span className="tabular-nums">
                        {row.startedAt === undefined
                          ? ''
                          : formatRunClock(row.startedAt, locale)}
                      </span>
                    </DataTableCell>
                    <DataTableCell overflow="truncate" showFrom="md">
                      <span className="tabular-nums">
                        {workflowRunDurationLabel(row)}
                      </span>
                    </DataTableCell>
                  </WorkflowRunTableRow>
                )}
                locale={locale}
              />
            ))}
          </DataTableFrame>
        </section>
      ))}
      {hiddenLoaded > 0 || hasMore ? (
        <div className="flex justify-end">
          <Button
            variant="secondary"
            size="compact"
            disabled={loadingMore}
            aria-busy={loadingMore}
            data-testid="workflows-runs-load-more"
            onClick={(): void => {
              // Rows already loaded are revealed first; the host is asked
              // for more only once every loaded row is drawn.
              setRenderLimit(
                (current) =>
                  Math.max(current, highlightEntry + 1) + HISTORY_RENDER_BATCH,
              );
              if (hiddenLoaded === 0) onLoadMore?.();
            }}
          >
            Load more
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** One history row, single or folded, in its own table body. */
function HistoryEntry({
  entry,
  open,
  childLimit,
  onToggle,
  onShowMoreChildren,
  renderRun,
  locale,
}: {
  readonly entry: WorkflowRunHistoryEntry;
  readonly open: boolean;
  readonly childLimit: number;
  readonly onToggle: () => void;
  readonly onShowMoreChildren: () => void;
  readonly renderRun: (row: WorkflowRunRow, child: boolean) => JSX.Element;
  readonly locale: string | undefined;
}): JSX.Element {
  if (entry.kind === 'single') {
    return <DataTableBody>{renderRun(entry.row, false)}</DataTableBody>;
  }
  const children = open ? entry.rows.slice(0, childLimit) : [];
  const more = open ? entry.rows.length - children.length : 0;
  return (
    <DataTableBody>
      <FoldedRunRow
        foldKey={entry.key}
        rows={entry.rows}
        open={open}
        onToggle={onToggle}
        locale={locale}
      />
      {children.map((row) => renderRun(row, true))}
      {more > 0 ? (
        <DataTableRow data-testid="workflows-run-group-show-more">
          <DataTableCell colSpan={6}>
            <span className="pl-6">
              <Button variant="ghost" size="sm" onClick={onShowMoreChildren}>
                <span className="tabular-nums">
                  {`Show ${String(Math.min(more, FOLDED_CHILD_LIMIT))} more`}
                </span>
              </Button>
            </span>
          </DataTableCell>
        </DataTableRow>
      ) : null}
    </DataTableBody>
  );
}

/**
 * Two or more runs of one workflow on one day, as one row: the newest run's
 * glyph and the name, who started them, the outcome strip, the newest run's
 * time and the typical time. Activating it shows or hides its runs.
 */
function FoldedRunRow({
  foldKey,
  rows,
  open,
  onToggle,
  locale,
}: {
  readonly foldKey: string;
  readonly rows: readonly WorkflowRunRow[];
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly locale: string | undefined;
}): JSX.Element | null {
  const [newest] = rows;
  if (newest === undefined) return null;
  const { runs, failed } = foldedRunCounts(rows);
  return (
    <DataTableRow
      data-testid="workflows-run-group"
      data-fold-key={foldKey}
      data-run-keys={rows.map((row) => row.key).join(' ')}
      verticalAlign="top"
      aria-expanded={open}
      onActivate={onToggle}
    >
      <DataTableCell tone="primary" overflow="wrap">
        <div className="flex min-w-0 items-start gap-2">
          <span className="flex h-5 shrink-0 items-center fg-tertiary">
            <DisclosureChevron
              direction={open ? 'down' : 'right'}
              size="sm"
              animated
            />
          </span>
          <WorkflowRunStatusGlyph
            status={newest.status}
            attention={newest.attention}
          />
          <span
            className={`min-w-0 fg-primary ${REPLAY_MASK_CLASS}`}
            data-testid="workflows-run-group-name"
          >
            {newest.name}
          </span>
        </div>
      </DataTableCell>
      <DataTableCell overflow="truncate" showFrom="lg">
        {summarizeRunStarters(rows)}
      </DataTableCell>
      <DataTableCell showFrom="sm">
        <span className="flex min-w-0 items-center gap-2 text-xs tabular-nums">
          <RunOutcomeStrip
            outcomes={foldedRunOutcomes(rows)}
            label={describeFoldedOutcomes(rows)}
          />
          {failed > 0 ? (
            <span className="truncate">
              <span className="fg-destructive-strong">{`${String(failed)} failed`}</span>
              <span className="fg-tertiary">{` of ${String(runs)}`}</span>
            </span>
          ) : (
            <span className="truncate fg-tertiary">
              {describeRunCount(runs)}
            </span>
          )}
        </span>
      </DataTableCell>
      <DataTableCell overflow="truncate" showFrom="sm">
        <span className="tabular-nums">
          {newest.startedAt === undefined
            ? ''
            : formatRunClock(newest.startedAt, locale)}
        </span>
      </DataTableCell>
      <DataTableCell overflow="truncate" showFrom="md">
        <span className="tabular-nums">{medianRunDuration(rows)}</span>
      </DataTableCell>
      <DataTableCell align="right" />
    </DataTableRow>
  );
}
