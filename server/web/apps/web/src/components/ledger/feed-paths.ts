export const FEED_PAGE_HREF = '/portal/feed';

export const FEED_RUN_PARAM = 'run';

export function feedRunHref(executionId: string): string {
  return `${FEED_PAGE_HREF}?${new URLSearchParams({ [FEED_RUN_PARAM]: executionId }).toString()}`;
}
