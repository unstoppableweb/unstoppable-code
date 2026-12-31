import type { DaemonRouteRegistryDomain } from './types';

export const REVIEW_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    // CAN-9910: code-review manual generation, open-view poll scheduling,
    // arming and comment writes require an active proven-peer lease.
    'core.review.create',
    'core.review.view.setOpen',
    'core.review.arm',
    'core.review.comment.upsert',
    'core.review.comment.reply',
  ],
  sameKeyFencedOperations: [
    // CAN-9910: keyed review writes on core-daemon; a fenced call may have
    // reached the owner and replays under the same idempotency key.
    'core.review.create',
    'core.review.arm',
    'core.review.comment.upsert',
    'core.review.comment.reply',
  ],
};
