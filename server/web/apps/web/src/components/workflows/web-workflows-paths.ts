import { WORKFLOWS_PAGE_HREF } from '@/components/remote-control/sidebar-nav-actions';

export const WORKFLOWS_LIBRARY_HREF = `${WORKFLOWS_PAGE_HREF}/library`;

export const WORKFLOW_RUN_PARAM = 'run';

export function workflowRunHref(executionId: string): string {
  return `${WORKFLOWS_PAGE_HREF}?${new URLSearchParams({ [WORKFLOW_RUN_PARAM]: executionId }).toString()}`;
}

export const WORKFLOWS_CHROME = { activeNavKey: 'workflows' } as const;
export const WORKFLOWS_CHROME_SCOPE = {
  path: WORKFLOWS_PAGE_HREF,
  descendants: true,
};

export const WORKFLOW_RUNS_QUERY_PARAM = 'q';

export function workflowRunsForHref(name: string): string {
  return `${WORKFLOWS_PAGE_HREF}?${new URLSearchParams({ [WORKFLOW_RUNS_QUERY_PARAM]: name }).toString()}`;
}
