import { WORKFLOWS_PAGE_HREF } from '@/components/remote-control/sidebar-nav-actions';

/** Workflows › Library on the web. */
export const WORKFLOWS_LIBRARY_HREF = `${WORKFLOWS_PAGE_HREF}/library`;

/** The search parameter naming the run open over the Runs list. */
export const WORKFLOW_RUN_PARAM = 'run';

/**
 * A cloud run open over the web Workflows Runs list (CAN-6341): a link a
 * person can share or a notification can open.
 */
export function workflowRunHref(executionId: string): string {
  return `${WORKFLOWS_PAGE_HREF}?${new URLSearchParams({ [WORKFLOW_RUN_PARAM]: executionId }).toString()}`;
}

/** The rail's Workflows row is current on the page and every run's page. */
export const WORKFLOWS_CHROME = { activeNavKey: 'workflows' } as const;
export const WORKFLOWS_CHROME_SCOPE = {
  path: WORKFLOWS_PAGE_HREF,
  descendants: true,
};

/** The search parameter carrying the Runs list's search, such as a workflow's name. */
export const WORKFLOW_RUNS_QUERY_PARAM = 'q';

/** The Runs list searching for one workflow's runs (Library › View runs). */
export function workflowRunsForHref(name: string): string {
  return `${WORKFLOWS_PAGE_HREF}?${new URLSearchParams({ [WORKFLOW_RUNS_QUERY_PARAM]: name }).toString()}`;
}
