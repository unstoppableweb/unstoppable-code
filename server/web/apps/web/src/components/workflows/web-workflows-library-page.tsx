'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import { listCloudRunDefinitions } from '@canopy/app-state/cloud-pipeline-runs';
import type { PipelineDefinitionSummary } from '@canopy/protocol/canopy-core';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  cloudDefinitionIdOfRow,
  cloudDefinitionLastRuns,
  cloudDefinitionLibraryRow,
  CloudWorkflowRunDialog,
  countLibraryFacets,
  EMPTY_WORKFLOW_LIBRARY_FILTERS,
  filterLibraryRows,
  sortLibraryRows,
  useShownLibraryFilters,
  WorkflowsLibraryEmptyState,
  WorkflowsLibraryTable,
  WorkflowsLibraryTableSkeleton,
  WorkflowsLibraryToolbar,
  type WorkflowLibraryAction,
  type WorkflowLibraryFilters,
  type WorkflowLibraryRow,
  type WorkflowLibrarySort,
  type WorkflowTriggerKind,
} from '@canopy/ui-app/workflows';
import {
  ErrorState,
  Notice,
  PageColumn,
  type SelectOption,
} from '@canopy/ui-shared/components';
import { useSidebarChrome } from '@/components/remote-control/sidebar/use-sidebar-live-source';
import { useWorkspaceContextOrganizations } from '@/components/workspace-context-organizations-context';
import { useMinuteClock } from '@canopy/ui-shared/lib';
import { useBrandOptional } from '@/components/brand-provider';
import { useCloudRunsState } from './use-cloud-runs-state';
import { useWebWorkflows } from './web-workflows-provider';
import { WebWorkflowsConnectionNotice } from './web-workflows-connection-notice';
import { WebWorkflowsHeader } from './web-workflows-header';
import {
  WORKFLOWS_CHROME,
  WORKFLOWS_CHROME_SCOPE,
  workflowRunHref,
  workflowRunsForHref,
} from './web-workflows-paths';

const CLOUD_TRIGGERS: readonly WorkflowTriggerKind[] = [
  'manual',
  'plan-approved',
  'task-ready',
  'workflow',
];

const LIBRARY_ROWS_MAX = 500;

type Listed =
  | { readonly status: 'loading' }
  | { readonly status: 'failed'; readonly message: string }
  | {
      readonly status: 'ready';
      readonly items: readonly PipelineDefinitionSummary[];
      readonly partial: boolean;
    };

export function WebWorkflowsLibraryPage(): JSX.Element {
  useSidebarChrome(WORKFLOWS_CHROME, WORKFLOWS_CHROME_SCOPE);
  const router = useRouter();
  const { connection, invoker, runs } = useWebWorkflows();
  const online = connection.state === 'online';
  useEffect(
    () => (runs === null || !online ? undefined : runs.retain()),
    [runs, online],
  );
  const runsState = useCloudRunsState(runs);
  const lastRuns = useMemo(
    () => cloudDefinitionLastRuns(runsState.runs),
    [runsState.runs],
  );
  const closed = connection.state === 'closed';
  const { organizations, workspaceContext } =
    useWorkspaceContextOrganizations();
  const now = useMinuteClock();

  const [listed, setListed] = useState<Listed>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (invoker === null || !online) return undefined;
    let live = true;
    void (async (): Promise<void> => {
      const items: PipelineDefinitionSummary[] = [];
      let partial = false;
      let cursor: string | undefined;
      try {
        do {
          const page = await listCloudRunDefinitions(invoker, { cursor });
          items.push(...page.items);
          partial ||= page.unavailableSources.some(
            (source) => source === 'curated' || source === 'shared',
          );
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined && items.length < LIBRARY_ROWS_MAX);
        if (live) setListed({ status: 'ready', items, partial });
      } catch (error) {
        if (live)
          setListed({
            status: 'failed',
            message: error instanceof Error ? error.message : String(error),
          });
      }
    })();
    return (): void => {
      live = false;
    };
  }, [attempt, invoker, online, connection.generation]);

  const organizationName = useCallback(
    (organizationId: string): string | undefined =>
      organizations.find((organization) => organization.id === organizationId)
        ?.name,
    [organizations],
  );
  const rows = useMemo(
    () =>
      listed.status === 'ready'
        ? listed.items.map((item) =>
            cloudDefinitionLibraryRow(
              item,
              organizationName,
              lastRuns.get(item.definitionId),
            ),
          )
        : [],
    [lastRuns, listed, organizationName],
  );

  const [storedFilters, setFilters] = useState<WorkflowLibraryFilters>(
    EMPTY_WORKFLOW_LIBRARY_FILTERS,
  );
  const filters = useShownLibraryFilters(storedFilters);
  const [sort, setSort] = useState<WorkflowLibrarySort>('name');
  const counts = useMemo(() => countLibraryFacets(rows), [rows]);
  const sorted = useMemo(
    () => sortLibraryRows(filterLibraryRows(rows, filters), sort),
    [filters, rows, sort],
  );

  const brand = useBrandOptional();
  const owners = useMemo(
    (): SelectOption[] => [
      {
        value: serializeWorkspaceContext(PERSONAL_WORKSPACE_CONTEXT),
        label: 'Personal',
      },
      ...organizations.map((organization) => ({
        value: serializeWorkspaceContext({
          kind: 'organization',
          organizationId: organization.id,
        }),
        label: organization.name,
      })),
    ],
    [organizations],
  );
  const selectedOwner = serializeWorkspaceContext(workspaceContext);
  const initialOwner = owners.some((option) => option.value === selectedOwner)
    ? selectedOwner
    : serializeWorkspaceContext(PERSONAL_WORKSPACE_CONTEXT);

  const [running, setRunning] = useState<WorkflowLibraryRow | null>(null);
  const handleAction = useCallback(
    (row: WorkflowLibraryRow, action: WorkflowLibraryAction): void => {
      if (action === 'run') setRunning(row);
      else if (action === 'view-runs')
        router.push(workflowRunsForHref(row.name));
    },
    [router],
  );
  const runningId =
    running === null ? undefined : cloudDefinitionIdOfRow(running);

  return (
    <main className="w-full pb-8 pt-8" data-testid="web-workflows-library-page">
      <PageColumn width="xwide">
        <WebWorkflowsHeader tab="workflows-library" />
        <div
          className="flex flex-col gap-4 pt-4"
          data-testid="workflows-library"
        >
          <WebWorkflowsConnectionNotice connection={connection} />
          {listed.status === 'ready' && listed.partial ? (
            <Notice
              intent="attention"
              data-testid="workflows-library-load-error"
            >
              Couldn&apos;t load some workflows. The rest are listed.
            </Notice>
          ) : null}
          {closed ? null : (
            <>
              <WorkflowsLibraryToolbar
                filters={filters}
                onFiltersChange={setFilters}
                sort={sort}
                onSortChange={setSort}
                counts={counts}
                triggers={CLOUD_TRIGGERS}
                projects={[]}
                total={rows.length}
                matched={sorted.length}
              />
              {listed.status === 'failed' ? (
                <ErrorState
                  testId="workflows-library-load-failed"
                  retryTestId="workflows-library-retry"
                  message={`Couldn't load workflows. ${listed.message}`}
                  onRetry={(): void => {
                    setListed({ status: 'loading' });
                    setAttempt((current) => current + 1);
                  }}
                />
              ) : listed.status === 'loading' ? (
                <WorkflowsLibraryTableSkeleton compact />
              ) : sorted.length === 0 ? (
                <WorkflowsLibraryEmptyState
                  filters={filters}
                  onClearFilters={(): void =>
                    setFilters(EMPTY_WORKFLOW_LIBRARY_FILTERS)
                  }
                />
              ) : (
                <WorkflowsLibraryTable
                  compact
                  rows={sorted}
                  now={now}
                  onOpen={(row): void => handleAction(row, 'run')}
                  onAction={handleAction}
                  showAll={filters.query.trim() !== ''}
                />
              )}
            </>
          )}
        </div>
        {running !== null && runningId !== undefined && invoker !== null ? (
          <CloudWorkflowRunDialog
            invoker={invoker}
            definitionId={runningId}
            name={running.name}
            owners={owners}
            initialOwner={initialOwner}
            {...(brand?.displayName === undefined
              ? {}
              : { reviewApprovalBrandName: brand.displayName })}
            onClose={(): void => setRunning(null)}
            onStarted={(executionId): void => {
              setRunning(null);
              router.push(workflowRunHref(executionId));
            }}
          />
        ) : null}
      </PageColumn>
    </main>
  );
}
