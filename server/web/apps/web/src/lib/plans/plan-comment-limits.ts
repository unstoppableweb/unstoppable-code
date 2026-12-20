import {
  MAX_PLAN_COMMENTS_PER_THREAD,
  MAX_PLAN_COMMENT_THREADS,
} from '@canopy/protocol/canopy-core';

export const MAX_COMMENT_THREADS = MAX_PLAN_COMMENT_THREADS;
export const MAX_COMMENTS_PER_THREAD = 500;
/** Bounded read cap aligned with the daemon protocol so accumulated threads
 * past 999 comments can still page cleanly without unbounded queries. */
export const MAX_COMMENTS_PER_THREAD_READ = MAX_PLAN_COMMENTS_PER_THREAD;
