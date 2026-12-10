// ---------------------------------------------------------------------------
// The Slack event sweeper (CAN-7605), run every minute by the
// `slack-event-sweep` CronJob through `POST /api/internal/slack/events/sweep`.
//
// It is the only thing that recovers, clears and deletes Slack's
// `channel_events` rows.
// One pass:
//
// 1. abandons pending rows older than 1 hour (a mention answered that late is
//    worse than none);
// 2. claims pending rows past a 30-second grace period, clear of in-flight
//    endpoint publishes, under a 60-second lease (so overlapping sweeps do not
//    double-publish), and republishes them; skipped entirely while publishing
//    is disabled;
// 3. clears the text of rows older than 24 hours and deletes rows older than
//    7 days, one batch each;
// 4. deletes setup notice rows (`channel_setup_notices`, CAN-7607) last sent
//    more than 2 days ago, one batch;
// 5. deletes expired interest profiles (`channel_interest_profiles`,
//    CAN-9803), one batch.
//
// A deleted event takes its dispatch mapping with it (cascade).
// ---------------------------------------------------------------------------

import 'server-only';
import { loggerFor } from '@/lib/logger';
import { SLACK_DISPATCH_PUBLISH_TIMEOUT_MS } from './dispatch-publisher';
import {
  CHANNEL_SLACK_EVENT_STORE,
  CHANNEL_SLACK_SETUP_NOTICE_STORE,
} from './channel-tables/message-stores';
import type { SlackSetupNoticeStore } from './dispatch-store';
import { publishAndStamp, type PublishSlackDispatchJob } from './event-publish';
import type { ClaimedSlackEvent, SlackEventStore } from './event-store';
import { deleteExpiredSlackInterestProfiles } from './interest-profiles';

export const SLACK_EVENT_SWEEP_GRACE_MS = 30_000;
export const SLACK_EVENT_SWEEP_LEASE_MS = 60_000;
export const SLACK_EVENT_ABANDON_AFTER_MS = 60 * 60_000;
export const SLACK_EVENT_TEXT_RETENTION_MS = 24 * 60 * 60_000;
export const SLACK_EVENT_ROW_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const SLACK_SETUP_NOTICE_RETENTION_MS = 2 * 24 * 60 * 60_000;
export const SLACK_EVENT_SWEEP_BATCH = 25;
const PUBLISH_CONCURRENCY = 5;
/** About one claimed batch's worth of publishing: 5 rounds of 1.5 seconds. */
const CLAIM_BUDGET_MS = 10_000;

export interface SlackEventSweepResult {
  abandoned: number;
  republished: number;
  cleared: number;
  deleted: number;
  /** Setup notice rows pruned. */
  noticesPruned: number;
  /** Expired interest profiles deleted (CAN-9803). */
  profilesDeleted: number;
  hasMore: boolean;
}

export interface SlackEventSweepDeps {
  readonly store: SlackEventStore;
  readonly publish: PublishSlackDispatchJob;
  readonly isPublishingEnabled: () => Promise<boolean>;
  readonly notices: Pick<SlackSetupNoticeStore, 'prune'>;
  /** Deletes up to `batch` expired interest profiles (CAN-9803). */
  readonly deleteExpiredProfiles: (batch: number) => Promise<number>;
}

const log = loggerFor('slack/event-sweep');

function defaultDeps(): SlackEventSweepDeps {
  return {
    store: CHANNEL_SLACK_EVENT_STORE,
    notices: CHANNEL_SLACK_SETUP_NOTICE_STORE,
    deleteExpiredProfiles: deleteExpiredSlackInterestProfiles,
    publish: async (job) => {
      const { publishSlackDispatchJob } =
        await import('./dispatch-publisher-composition');
      return publishSlackDispatchJob(job);
    },
    isPublishingEnabled: async () => {
      const { isSlackDispatchPublishingEnabled } =
        await import('./dispatch-publisher-composition');
      return isSlackDispatchPublishingEnabled();
    },
  };
}

async function republish(
  deps: SlackEventSweepDeps,
  claimed: readonly ClaimedSlackEvent[],
  now: () => Date,
): Promise<number> {
  let published = 0;
  for (let start = 0; start < claimed.length; start += PUBLISH_CONCURRENCY) {
    const outcomes = await Promise.all(
      claimed
        .slice(start, start + PUBLISH_CONCURRENCY)
        .map((event) =>
          publishAndStamp(
            deps.store,
            deps.publish,
            event,
            SLACK_DISPATCH_PUBLISH_TIMEOUT_MS,
            now,
          ),
        ),
    );
    published += outcomes.filter((outcome) => outcome === 'published').length;
  }
  return published;
}

/** One sweep pass with one claim batch. `deps` is replaced only in tests. */
export async function sweepSlackEvents(
  options: {
    readonly now?: () => Date;
    readonly limit?: number;
    readonly budgetMs?: number;
  } = {},
  overrides: Partial<SlackEventSweepDeps> = {},
): Promise<SlackEventSweepResult> {
  const deps: SlackEventSweepDeps = { ...defaultDeps(), ...overrides };
  const now = options.now ?? ((): Date => new Date());
  const limit = options.limit ?? SLACK_EVENT_SWEEP_BATCH;
  const startedAt = Date.now();
  const budgetMs = options.budgetMs ?? Number.POSITIVE_INFINITY;
  const at = now().getTime();

  const abandoned = await deps.store.abandonStale(
    new Date(at - SLACK_EVENT_ABANDON_AFTER_MS),
    now(),
    limit,
  );
  if (abandoned > 0) {
    log.warn('Slack events abandoned unpublished', { count: abandoned });
  }

  let republished = 0;
  let claimedFull = false;
  if (
    (await deps.isPublishingEnabled()) &&
    budgetMs - (Date.now() - startedAt) >= CLAIM_BUDGET_MS
  ) {
    const claimed = await deps.store.claimPending({
      now: now(),
      createdAtOrBefore: new Date(at - SLACK_EVENT_SWEEP_GRACE_MS),
      createdAfter: new Date(at - SLACK_EVENT_ABANDON_AFTER_MS),
      leaseExpiredAtOrBefore: new Date(at - SLACK_EVENT_SWEEP_LEASE_MS),
      limit,
    });
    claimedFull = claimed.length >= limit;
    republished = await republish(deps, claimed, now);
  }

  const cleared = await deps.store.clearText(
    new Date(at - SLACK_EVENT_TEXT_RETENTION_MS),
    limit,
  );
  const deleted = await deps.store.deleteExpired(
    new Date(at - SLACK_EVENT_ROW_RETENTION_MS),
    limit,
  );
  const noticesPruned = await deps.notices.prune(
    new Date(at - SLACK_SETUP_NOTICE_RETENTION_MS),
    limit,
  );
  const profilesDeleted = await deps.deleteExpiredProfiles(limit);

  return {
    abandoned,
    republished,
    cleared,
    deleted,
    noticesPruned,
    profilesDeleted,
    hasMore:
      claimedFull ||
      abandoned >= limit ||
      cleared >= limit ||
      deleted >= limit ||
      noticesPruned >= limit ||
      profilesDeleted >= limit,
  };
}

const SWEEP_RUN_MAX_PASSES = 5;
const SWEEP_RUN_BUDGET_MS = 40_000;

/**
 * One scheduled sweep run: up to five passes inside a 40-second budget,
 * stopping early once a pass reports no more work. Called by the
 * `slack/events/sweep` route and the scheduler (CAN-7962).
 */
export async function runSlackEventSweepPasses(): Promise<SlackEventSweepResult> {
  const totals: SlackEventSweepResult = {
    abandoned: 0,
    republished: 0,
    cleared: 0,
    deleted: 0,
    noticesPruned: 0,
    profilesDeleted: 0,
    hasMore: false,
  };
  const deadline = Date.now() + SWEEP_RUN_BUDGET_MS;
  for (let pass = 0; pass < SWEEP_RUN_MAX_PASSES; pass += 1) {
    const result = await sweepSlackEvents({
      budgetMs: Math.max(1, deadline - Date.now()),
    });
    totals.abandoned += result.abandoned;
    totals.republished += result.republished;
    totals.cleared += result.cleared;
    totals.deleted += result.deleted;
    totals.noticesPruned += result.noticesPruned;
    totals.profilesDeleted += result.profilesDeleted;
    totals.hasMore = result.hasMore;
    if (!result.hasMore || Date.now() >= deadline) break;
  }
  return totals;
}
