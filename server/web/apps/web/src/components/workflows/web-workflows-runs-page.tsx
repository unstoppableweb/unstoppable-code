'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import { createCloudPipelineRunSession } from '@canopy/app-state/cloud-pipeline-runs';
import {
  cloudExecutionIdOfRow,
  CloudPipelineRunDialog,
  cloudWorkflowRunRow,
  EMPTY_WORKFLOW_RUN_FILTERS,
  isCloudRunRowControl,
  isListedCloudRun,
  sendCloudRunRowControl,
  WORKFLOW_RUN_STARTERS,
  WorkflowsRunsList,
  type WorkflowRunAction,
  type WorkflowRunFilters,
  type WorkflowRunKind,
  type WorkflowRunRow,
} from '@canopy/ui-app/workflows';
import {
  CopyDetailsButton,
  Notice,
  PageColumn,
} from '@canopy/ui-shared/components';
import { feedRunHref } from '@/components/ledger/feed-paths';
import { useLedgerFeedNavEnabled } from '@/components/ledger/ledger-feed-nav';
import { useSidebarChrome } from '@/components/remote-control/sidebar/use-sidebar-live-source';
import { marketplaceListPath } from '@/lib/marketplace/marketplace-params';
import { useWebWorkflows } from './web-workflows-provider';
import { WebWorkflowsHeader } from './web-workflows-header';
import {
  WORKFLOW_RUN_PARAM,
  WORKFLOW_RUNS_QUERY_PARAM,
  WORKFLOWS_CHROME,
  WORKFLOWS_CHROME_SCOPE,
  workflowRunHref,
} from './web-workflows-paths';
import { WORKFLOWS_PAGE_HREF } from '@/components/remote-control/sidebar-nav-actions';
import { useCloudRunsState } from './use-cloud-runs-state';
import { WebWorkflowsConnectionNotice } from './web-workflows-connection-notice';

/** Web lists cloud runs only: no automation runs or watchers (yet). */
const WEB_RUN_KINDS: readonly WorkflowRunKind[] = ['pipeline'];

/**
 * Workflows › Runs on the web (CAN-6341): the signed-in account's cloud runs
 * in the shared runs list, read and controlled over the browser's web core
 * connection (CAN-6214). A row opens the run in the shared cloud run dialog,
 * as on desktop, named in the URL (`?run=`) so it can be linked to; Cancel
 * and Start over go to the web core with the run's own id.
 */
export function WebWorkflowsRunsPage(): JSX.Element {
  useSidebarChrome(WORKFLOWS_CHROME, WORKFLOWS_CHROME_SCOPE);
  const router = useRouter();
  const searchParams = useSearchParams();
  const openRunId = searchParams.get(WORKFLOW_RUN_PARAM);
  // Library › View runs names the workflow to search for.
  const searchedName = searchParams.get(WORKFLOW_RUNS_QUERY_PARAM);
  const { connection, invoker, runs, controlKeys } = useWebWorkflows();
  // A run links to its Feed entries wherever the rail serves the Feed.
  const feedEnabled = useLedgerFeedNavEnabled();
  const online = connection.state === 'online';
  // A closed connection never reopens (the account signed out): the notice
  // says so, and no list waits for runs that will never load.
  const closed = connection.state === 'closed';
  // Listed and kept current while this page is shown and connected.
  useEffect(
    () => (runs === null || !online ? undefined : runs.retain()),
    [runs, online],
  );
  const state = useCloudRunsState(runs);

  // Library › View runs opens this page afresh, so the search starts there.
  const [query, setQuery] = useState(searchedName ?? '');
  const [filters, setFilters] = useState<WorkflowRunFilters>(
    EMPTY_WORKFLOW_RUN_FILTERS,
  );
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const [controlError, setControlError] = useState<string | null>(null);

  const rows = useMemo(
    () => state.runs.filter(isListedCloudRun).map(cloudWorkflowRunRow),
    [state.runs],
  );

  const openRow = useCallback(
    (row: WorkflowRunRow): void => {
      const executionId = cloudExecutionIdOfRow(row);
      if (executionId !== undefined) router.push(workflowRunHref(executionId));
    },
    [router],
  );

  const handleAction = useCallback(
    (row: WorkflowRunRow, action: WorkflowRunAction): void => {
      const executionId = cloudExecutionIdOfRow(row);
      if (executionId === undefined) return;
      if (action === 'respond' || action === 'inspect') {
        router.push(workflowRunHref(executionId));
        return;
      }
      if (!isCloudRunRowControl(action) || invoker === null || runs === null)
        return;
      const session = createCloudPipelineRunSession({
        invoker,
        executionId,
        onView: (view) => runs.upsert(view),
        controlKeys,
      });
      setControlError(null);
      setBusyKeys((current) => new Set(current).add(row.key));
      void sendCloudRunRowControl(session, action)
        .catch((error: unknown) => {
          setControlError(
            error instanceof Error ? error.message : String(error),
          );
        })
        .finally(() => {
          setBusyKeys((current) => {
            const next = new Set(current);
            next.delete(row.key);
            return next;
          });
        });
    },
    [controlKeys, invoker, router, runs],
  );

  return (
    // The web frame insets nothing at the top, as on the Feed.
    <main className="w-full pb-8 pt-8" data-testid="web-workflows-runs-page">
      <PageColumn width="xwide">
        <WebWorkflowsHeader tab="workflows" />
        <div className="flex flex-col gap-4 pt-4" data-testid="workflows-runs">
          <WebWorkflowsConnectionNotice connection={connection} />
          {state.error !== null && (
            <Notice
              intent="attention"
              data-testid="workflows-runs-cloud-error"
              actions={<CopyDetailsButton details={state.error.message} />}
            >
              Couldn&apos;t load cloud runs.
            </Notice>
          )}
          {controlError !== null && (
            <Notice
              errorSource="workflows-runs-control-error"
              intent="destructive"
              data-testid="workflows-runs-control-error"
              actions={<CopyDetailsButton details={controlError} />}
            >
              Couldn&apos;t update this run.
            </Notice>
          )}
          {!closed && (
            <WorkflowsRunsList
              rows={rows}
              loading={!state.loaded}
              query={query}
              onQueryChange={setQuery}
              filters={filters}
              onFiltersChange={setFilters}
              kinds={WEB_RUN_KINDS}
              starters={WORKFLOW_RUN_STARTERS}
              onOpen={openRow}
              onAction={handleAction}
              busyKeys={busyKeys}
              hasMore={state.nextCursor !== null}
              loadingMore={state.loadingMore}
              onLoadMore={(): void => void runs?.loadMore()}
              onBrowseMarketplace={(): void =>
                router.push(marketplaceListPath('workflows'))
              }
              layout="sectioned"
            />
          )}
        </div>
        {openRunId !== null &&
          invoker !== null &&
          runs !== null &&
          connection.generation > 0 && (
            // A new connection may have missed events: the run is read and
            // followed again.
            <CloudPipelineRunDialog
              key={`${openRunId}:${connection.generation}`}
              invoker={invoker}
              executionId={openRunId}
              onClose={(): void => router.replace(WORKFLOWS_PAGE_HREF)}
              onOpenRun={(executionId): void =>
                router.replace(workflowRunHref(executionId))
              }
              onView={(view): void => runs.upsert(view)}
              controlKeys={controlKeys}
              {...(feedEnabled && {
                onOpenFeed: (): void => router.push(feedRunHref(openRunId)),
              })}
            />
          )}
      </PageColumn>
    </main>
  );
}
