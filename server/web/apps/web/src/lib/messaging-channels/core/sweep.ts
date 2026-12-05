// ---------------------------------------------------------------------------
// The channel event sweeper (CAN-7605, generalized by CAN-9003). It is the
// only thing that recovers, clears and deletes a channel's message rows. One
// pass:
//
// 1. abandons pending rows older than 1 hour (a message answered that late
//    is worse than none);
// 2. claims pending rows past a 30-second grace period, clear of in-flight
//    endpoint publishes, under a 60-second lease (so overlapping sweeps do
//    not double-publish), and republishes them; skipped entirely while
//    publishing is disabled;
// 3. clears the text of rows older than 24 hours and deletes rows older than
//    7 days, one batch each;
// 4. deletes setup notice rows last sent more than 2 days ago, one batch.
//
// A deleted event takes its dispatch mapping with it (cascade).
// ---------------------------------------------------------------------------

import 'server-only';
import type { PublishResult } from '@canopy/pubsub';
import type { ChannelId } from './contract';
import type { ChannelWorkerLogger } from './dispatch';
import {
  CHANNEL_INGRESS_PUBLISH_TIMEOUT_MS,
  publishJobAndStamp,
} from './ingress';
import type { ChannelClaimedEvent, ChannelEventSweepStore } from './ports';

export const CHANNEL_EVENT_SWEEP_GRACE_MS = 30_000;
export const CHANNEL_EVENT_SWEEP_LEASE_MS = 60_000;
export const CHANNEL_EVENT_ABANDON_AFTER_MS = 60 * 60_000;
export const CHANNEL_EVENT_TEXT_RETENTION_MS = 24 * 60 * 60_000;
export const CHANNEL_EVENT_ROW_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const CHANNEL_SETUP_NOTICE_RETENTION_MS = 2 * 24 * 60 * 60_000;
export const CHANNEL_EVENT_SWEEP_BATCH = 25;
const PUBLISH_CONCURRENCY = 5;
/** About one claimed batch's worth of publishing: 5 rounds of 1.5 seconds. */
export const CHANNEL_SWEEP_CLAIM_BUDGET_MS = 10_000;
const CLAIM_BUDGET_MS = CHANNEL_SWEEP_CLAIM_BUDGET_MS;

export interface ChannelEventSweepResult {
  abandoned: number;
  republished: number;
  cleared: number;
  deleted: number;
  noticesPruned: number;
  hasMore: boolean;
}

export interface ChannelEventSweepDeps<K> {
  readonly store: ChannelEventSweepStore<K>;
  publish(event: ChannelClaimedEvent<K>): Promise<PublishResult>;
  isPublishingEnabled(): Promise<boolean>;
  readonly logger: ChannelWorkerLogger;
  /** Log fields for a key: IDs only. */
  logIds(key: K): Record<string, unknown>;
}

async function republish<K>(
  deps: ChannelEventSweepDeps<K>,
  claimed: readonly ChannelClaimedEvent<K>[],
  now: () => Date,
): Promise<number> {
  let published = 0;
  for (let start = 0; start < claimed.length; start += PUBLISH_CONCURRENCY) {
    const outcomes = await Promise.all(
      claimed.slice(start, start + PUBLISH_CONCURRENCY).map((event) =>
        publishJobAndStamp({
          key: event.key,
          publish: () => deps.publish(event),
          markPublished: (key, at) => deps.store.markPublished(key, at),
          deadlineMs: CHANNEL_INGRESS_PUBLISH_TIMEOUT_MS,
          now,
          onStampFailed: () =>
            deps.logger.warn(
              'channel_sweep.stamp_failed',
              deps.logIds(event.key),
            ),
        }),
      ),
    );
    published += outcomes.filter((outcome) => outcome === 'published').length;
  }
  return published;
}

/** One sweep pass with one claim batch. */
export async function sweepChannelEvents<K>(
  deps: ChannelEventSweepDeps<K>,
  options: {
    readonly now?: () => Date;
    readonly limit?: number;
    readonly budgetMs?: number;
    /** Claim only this channel's pending rows (see `ChannelEventClaimOptions`). */
    readonly channel: ChannelId;
  },
): Promise<ChannelEventSweepResult> {
  const now = options.now ?? ((): Date => new Date());
  const limit = options.limit ?? CHANNEL_EVENT_SWEEP_BATCH;
  const startedAt = Date.now();
  const budgetMs = options.budgetMs ?? Number.POSITIVE_INFINITY;
  const at = now().getTime();

  const abandoned = await deps.store.abandonStale(
    new Date(at - CHANNEL_EVENT_ABANDON_AFTER_MS),
    now(),
    limit,
  );
  if (abandoned > 0) {
    deps.logger.warn('channel_sweep.abandoned', { count: abandoned });
  }

  let republished = 0;
  let claimedFull = false;
  if (
    (await deps.isPublishingEnabled()) &&
    budgetMs - (Date.now() - startedAt) >= CLAIM_BUDGET_MS
  ) {
    const claimed = await deps.store.claimPending({
      now: now(),
      createdAtOrBefore: new Date(at - CHANNEL_EVENT_SWEEP_GRACE_MS),
      createdAfter: new Date(at - CHANNEL_EVENT_ABANDON_AFTER_MS),
      leaseExpiredAtOrBefore: new Date(at - CHANNEL_EVENT_SWEEP_LEASE_MS),
      limit,
      channel: options.channel,
    });
    claimedFull = claimed.length >= limit;
    republished = await republish(deps, claimed, now);
  }

  const cleared = await deps.store.clearText(
    new Date(at - CHANNEL_EVENT_TEXT_RETENTION_MS),
    limit,
  );
  const deleted = await deps.store.deleteExpired(
    new Date(at - CHANNEL_EVENT_ROW_RETENTION_MS),
    limit,
  );
  const noticesPruned = await deps.store.pruneNotices(
    new Date(at - CHANNEL_SETUP_NOTICE_RETENTION_MS),
    limit,
  );

  return {
    abandoned,
    republished,
    cleared,
    deleted,
    noticesPruned,
    hasMore:
      claimedFull ||
      abandoned >= limit ||
      cleared >= limit ||
      deleted >= limit ||
      noticesPruned >= limit,
  };
}
