import type { DaemonRouteRegistryDomain } from './types';

export const REVIEW_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    'core.review.create',
    'core.review.view.setOpen',
    'core.review.arm',
    'core.review.comment.upsert',
    'core.review.comment.reply',
  ],
  sameKeyFencedOperations: [
    'core.review.create',
    'core.review.arm',
    'core.review.comment.upsert',
    'core.review.comment.reply',
  ],
};
