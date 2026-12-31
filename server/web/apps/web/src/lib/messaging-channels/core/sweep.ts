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

export async function sweepChannelEvents<K>(
  deps: ChannelEventSweepDeps<K>,
  options: {
    readonly now?: () => Date;
    readonly limit?: number;
    readonly budgetMs?: number;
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
