'use client';

import { useCallback, useMemo, type JSX, type ReactNode } from 'react';
import { Button } from '@canopy/ui-shared/components';
import { useMinuteClock } from '@canopy/ui-shared/lib';
import {
  EMPTY_WORKFLOW_RUN_FILTERS,
  filterWorkflowRunRows,
  workflowRunFiltersActive,
  type WorkflowRunFilters,
} from './run-search';
import {
  WORKFLOW_RUN_STATUSES,
  type WorkflowRunAction,
  type WorkflowRunKind,
  type WorkflowRunRow,
  type WorkflowRunStarter,
  type WorkflowRunStatus,
} from './workflow-run-model';
import {
  WorkflowsRunsEmptyState,
  WorkflowsRunsTable,
  WorkflowsRunsToolbar,
  type WorkflowsRunsLibraryPreview,
} from './WorkflowsRuns';
import { WorkflowsRunsSections } from './WorkflowsRunsSections';

export interface WorkflowsRunsListProps {
  readonly rows: readonly WorkflowRunRow[];
  readonly loading: boolean;
  readonly query: string;
  readonly onQueryChange: (query: string) => void;
  readonly filters: WorkflowRunFilters;
  readonly onFiltersChange: (filters: WorkflowRunFilters) => void;
  readonly statuses?: readonly WorkflowRunStatus[];
  readonly kinds: readonly WorkflowRunKind[];
  readonly starters: readonly WorkflowRunStarter[];
  readonly onOpen: (row: WorkflowRunRow) => void;
  readonly onAction: (row: WorkflowRunRow, action: WorkflowRunAction) => void;
  readonly busyKeys?: ReadonlySet<string>;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly onLoadMore: () => void;
  readonly emptyState?: ReactNode;
  readonly onRunWorkflow?: () => void;
  readonly onNewWorkflow?: () => void;
  readonly onBrowseMarketplace?: () => void;
  readonly libraryPreview?: WorkflowsRunsLibraryPreview;
  readonly highlightKey?: string | null;
  readonly layout?: 'flat' | 'sectioned';
}

export function WorkflowsRunsList({
  rows,
  loading,
  query,
  onQueryChange,
  filters,
  onFiltersChange,
  statuses = WORKFLOW_RUN_STATUSES,
  kinds,
  starters,
  onOpen,
  onAction,
  busyKeys,
  hasMore,
  loadingMore,
  onLoadMore,
  emptyState,
  onRunWorkflow,
  onNewWorkflow,
  onBrowseMarketplace,
  libraryPreview,
  highlightKey,
  layout = 'flat',
}: WorkflowsRunsListProps): JSX.Element {
  const now = useMinuteClock();

  const visible = useMemo(
    () => filterWorkflowRunRows(rows, query, filters),
    [rows, filters, query],
  );

  const clearFilters = useCallback((): void => {
    onQueryChange('');
    onFiltersChange(EMPTY_WORKFLOW_RUN_FILTERS);
  }, [onFiltersChange, onQueryChange]);

  const emptyQuery = rows.length === 0 ? '' : query;
  const emptyFilters = rows.length === 0 ? EMPTY_WORKFLOW_RUN_FILTERS : filters;

  return (
    <>
      {rows.length > 0 && (
        <WorkflowsRunsToolbar
          query={query}
          onQueryChange={onQueryChange}
          filters={filters}
          onFiltersChange={onFiltersChange}
          statuses={statuses}
          kinds={kinds}
          starters={starters}
        />
      )}
      {loading && rows.length === 0 ? (
        <p className="py-8 text-center text-s fg-secondary" role="status">
          Loading runs…
        </p>
      ) : visible.length === 0 ? (
        <>
          {emptyState !== undefined &&
          !workflowRunFiltersActive(emptyQuery, emptyFilters) ? (
            emptyState
          ) : (
            <WorkflowsRunsEmptyState
              query={emptyQuery}
              filters={emptyFilters}
              onClearFilters={clearFilters}
              onRunWorkflow={onRunWorkflow}
              onNewWorkflow={onNewWorkflow}
              onBrowseMarketplace={onBrowseMarketplace}
              libraryPreview={libraryPreview}
            />
          )}
          {hasMore && (
            <div className="flex justify-center">
              <Button
                variant="secondary"
                size="compact"
                disabled={loadingMore}
                aria-busy={loadingMore}
                data-testid="workflows-runs-load-more"
                onClick={onLoadMore}
              >
                Load more
              </Button>
            </div>
          )}
        </>
      ) : layout === 'sectioned' ? (
        <WorkflowsRunsSections
          rows={visible}
          now={now}
          onOpen={onOpen}
          onAction={onAction}
          busyKeys={busyKeys}
          hasMore={hasMore}
          loadingMore={loadingMore}
          onLoadMore={onLoadMore}
          highlightKey={highlightKey}
          onShowFailedOnly={
            filters.status === 'failure'
              ? undefined
              : (): void => onFiltersChange({ ...filters, status: 'failure' })
          }
        />
      ) : (
        <WorkflowsRunsTable
          rows={visible}
          now={now}
          onOpen={onOpen}
          onAction={onAction}
          busyKeys={busyKeys}
          hasMore={hasMore}
          loadingMore={loadingMore}
          onLoadMore={onLoadMore}
          highlightKey={highlightKey}
          showKind={kinds.length > 1}
        />
      )}
    </>
  );
}
