'use client';

import { CodeBlock } from '@canopy/ui-shared/primitives/CodeBlock';
import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';
import { memo, useEffect, useState, type JSX, type ReactNode } from 'react';
import {
  Button,
  DataTableBody,
  DataTableCell,
  DataTableFrame,
  DataTableHead,
  DataTableHeaderCell,
  DataTableRow,
  EmptyState,
  ListRow,
  PageSearchControls,
  SearchEmptyState,
  PageSearchFilters,
  PageSearchRow,
  StatusGlyph,
  TableActionButton,
  TableActionsCell,
  Tooltip,
  pageFilter,
  useDataTableHideFrom,
} from '@canopy/ui-shared/components';
import {
  ChatIcon,
  DocumentSearchIcon,
  EyeOffIcon,
  MessageIcon,
  RerunIcon,
  SettingsIcon,
  StopIcon,
  WorkflowIcon,
  WorkflowsIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import {
  EMPTY_WORKFLOW_RUN_FILTERS,
  runSearchHint,
  workflowRunFiltersActive,
  type WorkflowRunFilters,
} from './run-search';
import type { WorkflowLibraryRow } from './workflow-library-model';
import { WorkflowStepChain } from './WorkflowsLibrary';
import {
  WORKFLOW_RUN_ACTION_LABELS,
  WORKFLOW_RUN_KIND_LABELS,
  WORKFLOW_RUN_LOCATION_LABELS,
  WORKFLOW_RUN_STATUS_LABELS,
  menuWorkflowRunActions,
  primaryWorkflowRunAction,
  workflowRunDurationLabel,
  workflowRunStarterLabel,
  workflowRunStatusGlyphState,
  workflowRunStatusLabel,
  workflowRunWhereLabel,
  type WorkflowRunAction,
  type WorkflowRunKind,
  type WorkflowRunRow,
  type WorkflowRunStarter,
  type WorkflowRunStatus,
} from './workflow-run-model';
import { useBotsOn } from './use-bots-on';
import { formatRunStarted } from './workflow-time';
import {
  WorkflowsRowMenu,
  type WorkflowsRowMenuItem,
  WorkflowsSearchField,
} from './workflows-controls';
import { Surface } from '@canopy/ui-shared/components';

const RUN_MENU_ROWS: Readonly<
  Record<
    WorkflowRunAction,
    Pick<WorkflowsRowMenuItem, 'icon' | 'group' | 'destructive' | 'removal'>
  >
> = {
  inspect: { icon: <DocumentSearchIcon />, group: 'open' },
  'open-library': { icon: <WorkflowsIcon />, group: 'open' },
  'open-workflow': { icon: <WorkflowIcon />, group: 'open' },
  rerun: { icon: <RerunIcon />, group: 'run' },
  retry: { icon: <RerunIcon />, group: 'run' },
  respond: { icon: <MessageIcon />, group: 'chat' },
  'go-to-chat': { icon: <ChatIcon />, group: 'chat' },
  'edit-limit': { icon: <SettingsIcon />, group: 'open' },
  'review-bot-mode': { icon: <SettingsIcon />, group: 'open' },
  hide: { icon: <EyeOffIcon />, removal: true },
  cancel: { icon: <StopIcon />, destructive: true },
};

export const WORKFLOWS_RUNS_RENDER_BATCH = 100;

const WORKFLOWS_RUNS_FIRST_FRAME_ROWS = 30;
const WORKFLOWS_RUNS_STEP_ROWS = 35;

function afterNextDraw(run: () => void): () => void {
  if (typeof window.requestIdleCallback === 'function') {
    const idle = window.requestIdleCallback(run, { timeout: 200 });
    return (): void => window.cancelIdleCallback(idle);
  }
  const timer = window.setTimeout(run, 32);
  return (): void => window.clearTimeout(timer);
}

export function WorkflowRunStatusGlyph({
  status,
  attention,
}: {
  readonly status: WorkflowRunStatus;
  readonly attention?: WorkflowRunRow['attention'];
}): JSX.Element {
  const label = workflowRunStatusLabel(status, attention);
  return (
    <Tooltip label={label}>
      <span
        className="flex h-5 w-4 shrink-0 items-center justify-center"
        data-status={status}
        data-attention={attention?.kind}
        data-testid="workflows-run-status"
      >
        <StatusGlyph
          state={
            attention?.kind === 'bot-mode'
              ? 'needs-you'
              : workflowRunStatusGlyphState(status)
          }
        />
        <span className="sr-only">{label}</span>
      </span>
    </Tooltip>
  );
}

export interface WorkflowsRunsToolbarProps {
  readonly query: string;
  readonly onQueryChange: (query: string) => void;
  readonly filters: WorkflowRunFilters;
  readonly onFiltersChange: (filters: WorkflowRunFilters) => void;
  readonly statuses: readonly WorkflowRunStatus[];
  readonly kinds: readonly WorkflowRunKind[];
  readonly starters: readonly WorkflowRunStarter[];
}

export function WorkflowsRunsToolbar({
  query,
  onQueryChange,
  filters,
  onFiltersChange,
  statuses,
  kinds,
  starters,
}: WorkflowsRunsToolbarProps): JSX.Element {
  const botsOn = useBotsOn();
  const hint = runSearchHint(query);
  const pageFilters = [
    pageFilter<WorkflowRunStatus>({
      key: 'status',
      title: 'Status',
      anyLabel: 'Any status',
      options: statuses.map((status) => ({
        value: status,
        label: WORKFLOW_RUN_STATUS_LABELS[status],
      })),
      selected: filters.status === null ? [] : [filters.status],
      onToggle: (status): void =>
        onFiltersChange({
          ...filters,
          status: filters.status === status ? null : status,
        }),
      onClear: (): void => onFiltersChange({ ...filters, status: null }),
      testId: 'workflows-runs-filter-status',
    }),
    ...(kinds.length > 1
      ? [
          pageFilter<WorkflowRunKind>({
            key: 'kind',
            title: 'Kind',
            anyLabel: 'Any kind',
            options: kinds.map((kind) => ({
              value: kind,
              label: WORKFLOW_RUN_KIND_LABELS[kind],
            })),
            selected: filters.kind === null ? [] : [filters.kind],
            onToggle: (kind): void =>
              onFiltersChange({
                ...filters,
                kind: filters.kind === kind ? null : kind,
              }),
            onClear: (): void => onFiltersChange({ ...filters, kind: null }),
            testId: 'workflows-runs-filter-kind',
          }),
        ]
      : []),
    pageFilter<WorkflowRunStarter>({
      key: 'starter',
      title: 'Started by',
      label:
        filters.starter === null
          ? 'Started by'
          : workflowRunStarterLabel(filters.starter, botsOn),
      anyLabel: 'Anything',
      options: starters.map((starter) => ({
        value: starter,
        label: workflowRunStarterLabel(starter, botsOn),
      })),
      selected: filters.starter === null ? [] : [filters.starter],
      onToggle: (starter): void =>
        onFiltersChange({
          ...filters,
          starter: filters.starter === starter ? null : starter,
        }),
      onClear: (): void => onFiltersChange({ ...filters, starter: null }),
      testId: 'workflows-runs-filter-starter',
    }),
  ];
  return (
    <div className="flex flex-col gap-1.5" data-testid="workflows-runs-toolbar">
      <PageSearchRow>
        <WorkflowsSearchField
          value={query}
          onChange={onQueryChange}
          placeholder="Search runs"
          testId="workflows-runs-search"
        />
        <PageSearchControls>
          <PageSearchFilters
            filters={pageFilters}
            onClearAll={(): void => onFiltersChange(EMPTY_WORKFLOW_RUN_FILTERS)}
            testId="workflows-runs-filter"
          />
        </PageSearchControls>
      </PageSearchRow>
      {hint === null ? null : (
        <p className="text-xs fg-tertiary" data-testid="workflows-runs-hint">
          {hint}
        </p>
      )}
    </div>
  );
}

function WorkflowRunWhenLine({
  row,
  now,
  locale,
}: {
  readonly row: WorkflowRunRow;
  readonly now: number;
  readonly locale: string | undefined;
}): JSX.Element {
  return (
    <span
      className={`truncate text-xs tabular-nums fg-tertiary ${useDataTableHideFrom('sm')}`}
      data-testid="workflows-run-when"
    >
      {[
        row.startedAt === undefined
          ? ''
          : formatRunStarted(row.startedAt, now, locale),
        workflowRunDurationLabel(row),
      ]
        .filter((part) => part !== '')
        .join(' · ')}
    </span>
  );
}

export interface WorkflowRunTableRowProps {
  readonly row: WorkflowRunRow;
  readonly now: number;
  readonly locale: string | undefined;
  readonly busy: boolean;
  readonly highlighted: boolean;
  readonly expanded: boolean;
  readonly onActivate: (row: WorkflowRunRow) => void;
  readonly onAction: (row: WorkflowRunRow, action: WorkflowRunAction) => void;
  readonly renderActions?: (row: WorkflowRunRow) => ReactNode;
  readonly cancelAsIcon?: boolean;
  readonly wrapName?: boolean;
  readonly title?: string;
  readonly indented?: boolean;
  readonly tagLocal?: boolean;
  readonly children: ReactNode;
}

export function WorkflowRunTableRow({
  row,
  now,
  locale,
  busy,
  highlighted,
  expanded,
  onActivate,
  onAction,
  renderActions,
  cancelAsIcon = false,
  wrapName = false,
  title,
  indented = false,
  tagLocal = false,
  children,
}: WorkflowRunTableRowProps): JSX.Element {
  const interactive = row.result.available || row.output !== undefined;
  const primary = primaryWorkflowRunAction(row.actions);
  const detail =
    row.detail ?? (row.result.available ? undefined : row.result.reason);
  return (
    <DataTableRow
      data-testid="workflows-run-row"
      data-run-key={row.key}
      data-run-kind={row.kind}
      data-run-status={row.status}
      data-highlighted={highlighted ? 'true' : undefined}
      selected={highlighted}
      focusable={highlighted}
      verticalAlign="top"
      aria-expanded={
        !row.result.available && row.output !== undefined ? expanded : undefined
      }
      onActivate={interactive ? (): void => onActivate(row) : undefined}
    >
      <DataTableCell tone="primary" overflow={wrapName ? 'wrap' : 'nowrap'}>
        <div className={`flex min-w-0 gap-2 ${indented ? 'pl-6' : ''}`}>
          <WorkflowRunStatusGlyph
            status={row.status}
            attention={row.attention}
          />
          <div className="flex min-w-0 flex-col gap-1">
            <span className="flex min-w-0 items-center gap-1.5">
              <span
                className={`${wrapName ? '' : 'truncate'} fg-primary ${
                  title === undefined ? REPLAY_MASK_CLASS : 'tabular-nums'
                }`}
                data-testid="workflows-run-name"
              >
                {title ?? row.name}
              </span>
              {row.location === 'cloud' ? (
                <span
                  className="shrink-0 text-xs fg-tertiary"
                  data-testid="workflows-run-location-cloud"
                >
                  {WORKFLOW_RUN_LOCATION_LABELS.cloud}
                </span>
              ) : tagLocal && row.location === 'local' ? (
                <span
                  className="shrink-0 text-xs fg-tertiary"
                  data-testid="workflows-run-location-local"
                >
                  {WORKFLOW_RUN_LOCATION_LABELS.local}
                </span>
              ) : null}
            </span>
            {detail ? (
              <span
                className={`truncate text-xs fg-tertiary ${REPLAY_BLOCK_CLASS}`}
                data-testid="workflows-run-detail"
              >
                {detail}
              </span>
            ) : null}
            <WorkflowRunWhenLine row={row} now={now} locale={locale} />
            {expanded && row.output !== undefined ? (
              <div className="pt-1 empty:hidden">
                <Surface
                  variant="subtle"
                  corner="8"
                  className="overflow-hidden"
                >
                  <CodeBlock
                    variant="document"
                    inset="compact"
                    size="xs"
                    wrap="words"
                    tone="secondary"
                    replay="block"
                    className="max-h-40"
                    data-testid="workflows-run-output"
                  >
                    {row.output}
                  </CodeBlock>
                </Surface>
              </div>
            ) : null}
          </div>
        </div>
      </DataTableCell>
      {children}
      <DataTableCell align="right">
        <TableActionsCell testId="workflows-run-actions">
          {renderActions ? (
            renderActions(row)
          ) : primary === 'cancel' && cancelAsIcon ? (
            <TableActionButton
              label={WORKFLOW_RUN_ACTION_LABELS.cancel}
              disabled={busy}
              testId="workflows-run-action-cancel"
              onClick={(): void => onAction(row, 'cancel')}
            >
              <StopIcon size="sm" aria-hidden="true" />
            </TableActionButton>
          ) : primary ? (
            <Button
              variant="secondary"
              size="compact"
              disabled={busy}
              data-testid={`workflows-run-action-${primary}`}
              onClick={(): void => onAction(row, primary)}
            >
              {WORKFLOW_RUN_ACTION_LABELS[primary]}
            </Button>
          ) : null}
          <WorkflowsRowMenu
            label={`More actions for ${row.name}`}
            testId="workflows-run-menu"
            items={menuWorkflowRunActions(row.actions).map((action) => ({
              id: action,
              label: WORKFLOW_RUN_ACTION_LABELS[action],
              ...RUN_MENU_ROWS[action],
              onSelect: (): void => onAction(row, action),
            }))}
          />
        </TableActionsCell>
      </DataTableCell>
    </DataTableRow>
  );
}

export interface WorkflowsRunsTableProps {
  readonly rows: readonly WorkflowRunRow[];
  readonly now: number;
  readonly locale?: string;
  readonly onOpen: (row: WorkflowRunRow) => void;
  readonly onAction: (row: WorkflowRunRow, action: WorkflowRunAction) => void;
  readonly busyKeys?: ReadonlySet<string>;
  readonly renderActions?: (row: WorkflowRunRow) => ReactNode;
  readonly hasMore?: boolean;
  readonly loadingMore?: boolean;
  readonly onLoadMore?: () => void;
  readonly highlightKey?: string | null;
  readonly showKind?: boolean;
}

export const WorkflowsRunsTable = memo(function WorkflowsRunsTable({
  rows,
  now,
  locale,
  onOpen,
  onAction,
  busyKeys,
  renderActions,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  highlightKey = null,
  showKind = true,
}: WorkflowsRunsTableProps): JSX.Element {
  const botsOn = useBotsOn();
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [renderLimit, setRenderLimit] = useState(WORKFLOWS_RUNS_RENDER_BATCH);
  const [drawnLimit, setDrawnLimit] = useState(WORKFLOWS_RUNS_FIRST_FRAME_ROWS);
  const highlightedIndex =
    highlightKey === null
      ? -1
      : rows.findIndex((row) => row.key === highlightKey);
  const limit = Math.max(renderLimit, highlightedIndex + 1);
  const shown = rows.slice(
    0,
    Math.max(Math.min(limit, drawnLimit), highlightedIndex + 1),
  );
  const drawnAll = shown.length >= Math.min(rows.length, limit);
  useEffect(() => {
    if (drawnAll) return undefined;
    return afterNextDraw(() => {
      setDrawnLimit((drawn) => drawn + WORKFLOWS_RUNS_STEP_ROWS);
    });
  }, [drawnAll, drawnLimit]);
  const hiddenLoaded = rows.length - Math.min(rows.length, limit);

  const activate = (row: WorkflowRunRow): void => {
    if (row.result.available) {
      onOpen(row);
      return;
    }
    if (row.output !== undefined) {
      setExpandedKey((current) => (current === row.key ? null : row.key));
    }
  };

  return (
    <div className="flex min-h-0 flex-col" data-testid="workflows-runs-table">
      <DataTableFrame
        layout="fixed"
        breakpoints="container"
        minWidth="20rem"
        caption="Workflow runs"
      >
        <DataTableHead>
          <DataTableHeaderCell minWidth="12rem">Workflow</DataTableHeaderCell>
          {showKind && (
            <DataTableHeaderCell width="6rem" showFrom="md">
              Kind
            </DataTableHeaderCell>
          )}
          <DataTableHeaderCell width="7rem" showFrom="lg">
            Started by
          </DataTableHeaderCell>
          <DataTableHeaderCell width="12rem" showFrom="xl">
            Where
          </DataTableHeaderCell>
          <DataTableHeaderCell width="9rem" showFrom="sm">
            Started
          </DataTableHeaderCell>
          <DataTableHeaderCell width="6rem" showFrom="sm">
            Duration
          </DataTableHeaderCell>
          <DataTableHeaderCell width="8rem" align="right" labelHidden>
            Actions
          </DataTableHeaderCell>
        </DataTableHead>
        <DataTableBody>
          {shown.map((row) => (
            <WorkflowRunTableRow
              key={row.key}
              row={row}
              now={now}
              locale={locale}
              busy={busyKeys?.has(row.key) === true}
              highlighted={highlightKey === row.key}
              expanded={expandedKey === row.key}
              onActivate={activate}
              onAction={onAction}
              renderActions={renderActions}
            >
              {showKind && (
                <DataTableCell overflow="truncate" showFrom="md">
                  {WORKFLOW_RUN_KIND_LABELS[row.kind]}
                </DataTableCell>
              )}
              <DataTableCell overflow="truncate" showFrom="lg">
                {row.starter
                  ? workflowRunStarterLabel(row.starter, botsOn)
                  : ''}
              </DataTableCell>
              <DataTableCell overflow="truncate" showFrom="xl" replay="mask">
                {workflowRunWhereLabel(row)}
              </DataTableCell>
              <DataTableCell overflow="truncate" showFrom="sm">
                {row.startedAt === undefined
                  ? ''
                  : formatRunStarted(row.startedAt, now, locale)}
              </DataTableCell>
              <DataTableCell overflow="truncate" showFrom="sm">
                <span className="tabular-nums">
                  {workflowRunDurationLabel(row)}
                </span>
              </DataTableCell>
            </WorkflowRunTableRow>
          ))}
        </DataTableBody>
      </DataTableFrame>
      {hiddenLoaded > 0 || hasMore ? (
        <div className="flex justify-end pt-3">
          <Button
            variant="secondary"
            size="compact"
            disabled={loadingMore}
            aria-busy={loadingMore}
            data-testid="workflows-runs-load-more"
            onClick={(): void => {
              setRenderLimit(
                (current) =>
                  Math.max(current, highlightedIndex + 1) +
                  WORKFLOWS_RUNS_RENDER_BATCH,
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
});

export interface WorkflowsRunsLibraryPreview {
  readonly rows: readonly WorkflowLibraryRow[];
  readonly onOpenRow: (row: WorkflowLibraryRow) => void;
  readonly onSeeLibrary: () => void;
}

export interface WorkflowsRunsEmptyStateProps {
  readonly query: string;
  readonly filters: WorkflowRunFilters;
  readonly onClearFilters: () => void;
  readonly onRunWorkflow?: () => void;
  readonly onNewWorkflow?: () => void;
  readonly onBrowseMarketplace?: () => void;
  readonly libraryPreview?: WorkflowsRunsLibraryPreview;
}

export function WorkflowsRunsEmptyState({
  query,
  filters,
  onClearFilters,
  onRunWorkflow,
  onNewWorkflow,
  onBrowseMarketplace,
  libraryPreview,
}: WorkflowsRunsEmptyStateProps): JSX.Element {
  if (workflowRunFiltersActive(query, filters)) {
    const trimmed = query.trim();
    return (
      <SearchEmptyState
        testId="workflows-runs-no-matches"
        title={
          trimmed === ''
            ? 'No runs match these filters'
            : `No runs match "${trimmed}"`
        }
        actionLabel="Clear filters"
        onAction={onClearFilters}
        actionTestId="workflows-runs-clear-filters"
      />
    );
  }
  const preview =
    libraryPreview !== undefined && libraryPreview.rows.length > 0
      ? libraryPreview
      : undefined;
  const actions = (
    <WorkflowsRunsEmptyActions
      onSeeLibrary={preview?.onSeeLibrary}
      onRunWorkflow={onRunWorkflow}
      onNewWorkflow={onNewWorkflow}
      onBrowseMarketplace={onBrowseMarketplace}
    />
  );
  return (
    <EmptyState
      testId="workflows-runs-empty"
      title="No runs yet"
      subtitle="Workflow runs from your library show up here."
      action={
        preview ? (
          <div className="flex flex-col items-center gap-4">
            <WorkflowsRunsLibraryPreviewList
              rows={preview.rows}
              onOpenRow={preview.onOpenRow}
            />
            {actions}
          </div>
        ) : (
          actions
        )
      }
    />
  );
}

function WorkflowsRunsLibraryPreviewList({
  rows,
  onOpenRow,
}: Pick<WorkflowsRunsLibraryPreview, 'rows' | 'onOpenRow'>): JSX.Element {
  return (
    <ul
      className="flex w-full max-w-md flex-col"
      aria-label="From your library"
      data-testid="workflows-runs-library-preview"
    >
      {rows.map((row) => (
        <li key={row.key}>
          <ListRow
            data-testid="workflows-runs-library-preview-row"
            data-row-key={row.key}
            onClick={(): void => onOpenRow(row)}
            description={
              <>
                <span className={REPLAY_MASK_CLASS}>{row.summary}</span>
                {row.sourceLabel ? (
                  <>
                    {row.summary ? ' · ' : ''}
                    <span
                      className={row.sourceIsPerson ? REPLAY_BLOCK_CLASS : ''}
                      data-testid="workflows-runs-library-preview-source"
                    >
                      {row.sourceLabel}
                    </span>
                  </>
                ) : null}
              </>
            }
            trailing={
              <WorkflowStepChain
                trigger={row.triggers[0] ?? 'manual'}
                steps={row.steps}
              />
            }
          >
            <span
              className={REPLAY_MASK_CLASS}
              data-testid="workflows-runs-library-preview-name"
            >
              {row.name}
            </span>
          </ListRow>
        </li>
      ))}
    </ul>
  );
}

function WorkflowsRunsEmptyActions({
  onSeeLibrary,
  onRunWorkflow,
  onNewWorkflow,
  onBrowseMarketplace,
}: Pick<
  WorkflowsRunsEmptyStateProps,
  'onRunWorkflow' | 'onNewWorkflow' | 'onBrowseMarketplace'
> & {
  readonly onSeeLibrary?: () => void;
}): JSX.Element {
  const follower = onSeeLibrary ? 'secondary' : 'primary';
  return (
    <div className="flex flex-wrap items-center justify-center gap-2">
      {onSeeLibrary ? (
        <Button
          variant="primary"
          size="md"
          data-testid="workflows-runs-empty-library"
          onClick={onSeeLibrary}
        >
          See your library
        </Button>
      ) : null}
      {onRunWorkflow ? (
        <Button
          variant={follower}
          size="md"
          data-testid="workflows-runs-empty-run"
          onClick={onRunWorkflow}
        >
          Run a workflow
        </Button>
      ) : onNewWorkflow ? (
        <Button
          variant={follower}
          size="md"
          data-testid="workflows-runs-empty-new"
          onClick={onNewWorkflow}
        >
          New workflow
        </Button>
      ) : null}
      {onBrowseMarketplace ? (
        <Button
          variant="secondary"
          size="md"
          data-testid="workflows-runs-empty-marketplace"
          onClick={onBrowseMarketplace}
        >
          Browse {CUSTOMIZE_LABEL}
        </Button>
      ) : null}
    </div>
  );
}
