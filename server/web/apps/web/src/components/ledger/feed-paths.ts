/** The web Feed. */
export const FEED_PAGE_HREF = '/portal/feed';

/** The search parameter naming the workflow run the Feed shows. */
export const FEED_RUN_PARAM = 'run';

/**
 * The Feed showing only the entries one workflow run's agents wrote
 * (CAN-6422), as a run's detail links to it.
 */
export function feedRunHref(executionId: string): string {
  return `${FEED_PAGE_HREF}?${new URLSearchParams({ [FEED_RUN_PARAM]: executionId }).toString()}`;
}
