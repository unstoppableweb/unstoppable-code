// ---------------------------------------------------------------------------
// Keeps the web's copy of this computer's Slack interest profile current
// (CAN-9803), through `core.slack.interestProfile.put` on the web core.
//
// - Only while Slack listening is on (its flag and the person's setting).
//   While it is off, an empty profile is shared once per run, which deletes
//   the web's copy; an install that never turned it on shares nothing.
// - A change to a source (a pull request's status, the Bots, the block list,
//   the setting) asks for a sync after a debounce; one runs a minute after
//   start and once a day, which refreshes the web copy's expiry.
// - An unchanged profile isn't sent again until the daily refresh.
// - A block list that can't be read shares nothing: the web copy keeps its
//   last terms until it expires, and a removed term never syncs by accident.
// - A source that failed to read (a Linear timeout) leaves its terms out of
//   the profile shared, and the sync tries again soon, as after a failed push.
// - Logs carry counts and outcomes only, never a term.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import type { SlackInterestTerm } from '@canopy/protocol/canopy-core';
import {
  sharedSlackInterestTerms,
  type LocalSlackInterestTerm,
  type SlackInterestTermsBuild,
} from './interest-terms';

/** After a source changes, the wait before a sync. */
export const SLACK_INTEREST_SYNC_DEBOUNCE_MS = 30_000;
/** The first sync after start. */
export const SLACK_INTEREST_SYNC_START_DELAY_MS = 60_000;
/** The refresh, well inside the web copy's three-day expiry. */
export const SLACK_INTEREST_SYNC_REFRESH_MS = 24 * 60 * 60_000;
/** An unchanged profile isn't sent again sooner than this. */
const SLACK_INTEREST_SYNC_UNCHANGED_MS = 20 * 60 * 60_000;
/** After a failed or unavailable push, or a source that failed, the wait before another try. */
export const SLACK_INTEREST_SYNC_RETRY_MS = 10 * 60_000;

/** How a push ended. */
export type SlackInterestPushOutcome =
  | 'stored'
  /** The account has no Slack link: nothing is stored. */
  | 'not_linked'
  /** The web core doesn't offer it, or the person is signed out. */
  | 'unavailable'
  | 'failed';

export type SlackInterestListening = 'on' | 'off' | 'never';

/** After a scoring call found no profile, the wait before it starts another sync. */
const SLACK_INTEREST_SCORING_SYNC_GAP_MS = 10 * 60_000;

export interface SlackInterestSyncDeps {
  /** The signed-in account a push stores under; null when signed out. */
  account(): Promise<string | null>;
  /**
   * Slack listening: `on` (its flag and the person's setting), `off`, or
   * `never` when the person never turned it on on this computer.
   */
  listening(): Promise<SlackInterestListening>;
  /** The profile, or null when the block list can't be read. */
  build(): Promise<SlackInterestTermsBuild | null>;
  push(terms: readonly SlackInterestTerm[]): Promise<SlackInterestPushOutcome>;
  now(): number;
  setTimeout(callback: () => void, ms: number): { cancel(): void };
  log(message: string, meta: Record<string, unknown>): void;
}

export interface SlackInterestSync {
  /** Asks for a sync after the debounce. */
  request(): void;
  /** Syncs now; resolves when it settles. */
  syncNow(): Promise<void>;
  /**
   * The latest profile built, or null before the first one: a sync is then
   * started, so a caller never waits on its sources.
   */
  currentTerms(): readonly LocalSlackInterestTerm[] | null;
  /**
   * The latest profile built, for an agent's Slack tab (CAN-9847): when
   * there is none yet, a sync runs and this answers once it has built one,
   * without waiting for its push. Null when that sync built none either
   * (signed out, Slack listening off, an unreadable block list).
   */
  builtTerms(): Promise<readonly LocalSlackInterestTerm[] | null>;
  dispose(): void;
}

function hashOf(terms: readonly SlackInterestTerm[]): string {
  return createHash('sha256').update(JSON.stringify(terms)).digest('hex');
}

export function createSlackInterestSync(
  deps: SlackInterestSyncDeps,
): SlackInterestSync {
  /** What the web holds for an account, as far as this run knows. */
  let shared: {
    readonly account: string;
    readonly hash: string;
    readonly at: number;
  } | null = null;
  let latest: readonly LocalSlackInterestTerm[] | null = null;
  let lastScoringSync: number | null = null;
  /** The one timer: the next sync, whichever reason is soonest. */
  let timer: {
    readonly at: number;
    readonly handle: { cancel(): void };
  } | null = null;
  let running: Promise<void> | null = null;
  /** Callers waiting for a build (or for the sync to end without one). */
  let buildWaiters: (() => void)[] = [];
  const settleBuildWaiters = (): void => {
    const waiting = buildWaiters;
    buildWaiters = [];
    for (const resolve of waiting) resolve();
  };
  let again = false;
  let disposed = false;

  /** Runs a sync in `ms`, unless one is already due sooner. */
  const runIn = (ms: number): void => {
    if (disposed) return;
    const at = deps.now() + ms;
    if (timer !== null && timer.at <= at) return;
    timer?.handle.cancel();
    timer = {
      at,
      handle: deps.setTimeout(() => {
        timer = null;
        void syncNow();
      }, ms),
    };
  };

  // Only a stored profile counts as shared: a `not_linked` push stores
  // nothing, so the next sync tries again once the person links Slack.
  const record = (
    outcome: SlackInterestPushOutcome,
    account: string,
    hash: string,
    terms: number,
  ): void => {
    deps.log('Slack interest profile sync', { outcome, terms });
    if (outcome === 'stored') {
      shared = { account, hash, at: deps.now() };
    } else if (outcome === 'failed' || outcome === 'unavailable') {
      // A connection or rollout gap is retried as a failure is, not left to
      // the daily refresh.
      runIn(SLACK_INTEREST_SYNC_RETRY_MS);
    }
  };

  const once = async (): Promise<void> => {
    const account = await deps.account();
    if (account === null) return;
    const sharedHere = shared?.account === account ? shared : null;
    const listening = await deps.listening();
    // An install that never listened has nothing on the web: no work.
    if (listening === 'never') return;
    if (listening === 'off') {
      // Deletes the web copy once per run and account, also one an earlier
      // run left (listening turned off before a sync, or a failed push).
      const empty = hashOf([]);
      if (sharedHere?.hash === empty) return;
      record(await deps.push([]), account, empty, 0);
      return;
    }
    const built = await deps.build();
    if (built === null) {
      deps.log('Slack interest profile sync', { outcome: 'blocked_unread' });
      return;
    }
    latest = built.terms;
    // A Slack tab waiting on the first build needn't wait for the push.
    settleBuildWaiters();
    // A source that failed comes back soon, not at the daily refresh.
    if (built.failedSources.length > 0) runIn(SLACK_INTEREST_SYNC_RETRY_MS);
    const terms = sharedSlackInterestTerms(built.terms);
    const hash = hashOf(terms);
    if (
      sharedHere?.hash === hash &&
      deps.now() - sharedHere.at < SLACK_INTEREST_SYNC_UNCHANGED_MS
    )
      return;
    record(await deps.push(terms), account, hash, terms.length);
  };

  const syncNow = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (running !== null) {
      again = true;
      return running;
    }
    running = (async (): Promise<void> => {
      try {
        do {
          again = false;
          await once();
        } while (again && !disposed);
      } catch {
        deps.log('Slack interest profile sync', { outcome: 'failed' });
        runIn(SLACK_INTEREST_SYNC_RETRY_MS);
      } finally {
        running = null;
        settleBuildWaiters();
        // The daily refresh, unless something sooner is due.
        runIn(SLACK_INTEREST_SYNC_REFRESH_MS);
      }
    })();
    return running;
  };

  runIn(SLACK_INTEREST_SYNC_START_DELAY_MS);

  return {
    request: () => runIn(SLACK_INTEREST_SYNC_DEBOUNCE_MS),
    syncNow,
    currentTerms: () => {
      // A scoring call starts a sync at most every ten minutes, so an
      // unreadable block list never makes each call rebuild the profile.
      if (
        latest === null &&
        (lastScoringSync === null ||
          deps.now() - lastScoringSync >= SLACK_INTEREST_SCORING_SYNC_GAP_MS)
      ) {
        lastScoringSync = deps.now();
        void syncNow();
      }
      return latest;
    },
    builtTerms: async () => {
      if (latest !== null || disposed) return latest;
      const built = new Promise<void>((resolve) => buildWaiters.push(resolve));
      void syncNow();
      await built;
      return latest;
    },
    dispose: () => {
      disposed = true;
      timer?.handle.cancel();
      timer = null;
    },
  };
}
