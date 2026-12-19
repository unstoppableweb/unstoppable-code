// ---------------------------------------------------------------------------
// Keeps the web's copy of this computer's Slack interest profile current
// (CAN-9803, CAN-9910), through `core.slack.interestProfile.put` on the web
// core.
//
// - Only while Slack listening is on (its flag and the person's setting).
//   While it is off, an empty profile is shared once per run, which deletes
//   the web's copy; an install that never turned it on shares nothing.
// - A change to a source (a pull request's status, the Bots, the block list,
//   the setting) asks for a sync after a debounce; one runs a minute after
//   start and once a day, which refreshes the web copy's expiry.
// - An unchanged profile isn't sent again until the daily refresh, unless
//   the last push may have stored without an answer (CAN-9910).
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
/** Bounded retry cadence while a committed block-list removal is still unreconciled. */
export const SLACK_INTEREST_REMOVAL_RETRY_MS = 60_000;
/** Maximum 1-minute retries for an unreconciled removal (half an hour). */
export const SLACK_INTEREST_REMOVAL_RETRY_MAX = 30;
/** Bounded wait for in-flight work during dispose(). */
const SLACK_INTEREST_DISPOSE_TIMEOUT_MS = 2_000;
/** A daemon outage can interrupt the first refresh after a restart. */
const BLOCK_LIST_RETRY_DELAYS_MS = [5_000, 30_000, 120_000] as const;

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
  /** The signed-in account a push stores under; null when signed out, undefined when unknown. */
  account(): Promise<string | null | undefined>;
  /**
   * Slack listening: `on` (its flag and the person's setting), `off`, or
   * `never` when the person never turned it on on this computer.
   */
  listening(): Promise<SlackInterestListening>;
  /**
   * The profile, `'superseded'` when invalidated by a concurrent consent,
   * account, or block-list change, or `null` when the block list can't be read.
   */
  build(
    signal?: AbortSignal,
  ): Promise<SlackInterestTermsBuild | 'superseded' | null>;
  push(
    terms: readonly SlackInterestTerm[],
    account: string,
    signal?: AbortSignal,
  ): Promise<SlackInterestPushOutcome>;
  /**
   * `account`'s web copy now matches this run's build (stored, or already
   * shared unchanged), or was deleted (listening off) (CAN-9910).
   */
  reflected?(what: 'built' | 'deleted', account: string): void;
  /**
   * Optional shorter retry delay (e.g. 1 minute while a committed block-list
   * removal is still unreconciled for `account`).
   */
  retryDelayMs?(account: string): number | undefined;
  now(): number;
  setTimeout(callback: () => void, ms: number): { cancel(): void };
  log(message: string, meta: Record<string, unknown>): void;
}

export interface SlackInterestSync {
  /** Asks for a sync after the debounce. */
  request(): void;
  /** Discards the previous account's snapshot and read retries and requests a fresh sync. */
  accountChanged(): void;
  /**
   * Invalidates the cached snapshot on a Slack consent change (listening
   * preference or feature flag); when `immediate` is true, syncs now so
   * opt-out clears without waiting for the debounce.
   */
  consentChanged?(immediate?: boolean): void;
  /** Synchronously invalidates the cached snapshot (e.g. on a block-list commit). */
  invalidateLatest?(): void;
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
  dispose(): Promise<void>;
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
  let accountGeneration = 0;
  let consentGeneration = 0;
  let readRetries = 0;
  /** The one timer: the next sync, whichever reason is soonest. */
  let timer: {
    readonly at: number;
    readonly readRetry: boolean;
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
  const stopController = new AbortController();
  let activeBuildAbort: AbortController | null = null;

  /** Runs a sync in `ms`, unless one is already due sooner. */
  const runIn = (
    ms: number,
    reason: 'sync' | 'readRetry' | 'daily' = 'sync',
  ): void => {
    if (disposed) return;
    const at = deps.now() + ms;
    if (timer !== null && timer.at <= at) return;
    timer?.handle.cancel();
    timer = {
      at,
      readRetry: reason === 'readRetry',
      handle: deps.setTimeout(() => {
        timer = null;
        // Only a retry that actually fires spends the budget. Other sources
        // and the removal listener can request a sync during the backoff.
        if (reason === 'readRetry') readRetries += 1;
        if (reason === 'daily') readRetries = 0;
        void syncNow();
      }, ms),
    };
  };

  const resetReadRetries = (): void => {
    readRetries = 0;
    if (timer?.readRetry) {
      timer.handle.cancel();
      timer = null;
    }
  };

  const cancelRetries = (): void => {
    readRetries = 0;
    timer?.handle.cancel();
    timer = null;
  };

  /**
   * Pushes `terms` for `account` and records what the web now holds. Only a
   * stored profile counts as shared: a `not_linked` push stores nothing, so
   * the next sync tries again once the person links Slack. A push that
   * failed (or threw) may have stored before its answer was lost (CAN-9910),
   * so even with the connection bound to the expected account, the web
   * copy is unknown until a later push is answered for the same account: an
   * unchanged profile is then sent again rather than trusted. Only
   * `unavailable` and `not_linked`, which stored nothing, keep what was
   * known. Answers `stored` only when it stored for `account`.
   */
  const pushAndRecord = async (
    account: string,
    terms: readonly SlackInterestTerm[],
    hash: string,
    startAccountGen: number,
    startConsentGen: number,
    mode: 'profile' | 'clear',
  ): Promise<SlackInterestPushOutcome> => {
    if (disposed) return 'unavailable';
    if (
      accountGeneration !== startAccountGen ||
      consentGeneration !== startConsentGen
    ) {
      if (mode === 'profile') {
        latest = null;
        if (consentGeneration !== startConsentGen) {
          cancelRetries();
        }
      }
      again = true;
      return 'unavailable';
    }
    const known = shared;
    shared = null;
    let outcome: SlackInterestPushOutcome;
    try {
      outcome = await deps.push(terms, account, stopController.signal);
    } catch {
      outcome = 'failed';
    }
    if (disposed) return 'unavailable';
    deps.log('Slack interest profile sync', {
      outcome,
      terms: terms.length,
    });
    if (outcome === 'stored') {
      if (
        accountGeneration === startAccountGen &&
        (await deps.account()) === account
      ) {
        shared = { account, hash, at: deps.now() };
      } else {
        // The account changed during dispatch. Rebuild before recording
        // a result for the current desktop session.
        outcome = 'failed';
      }
    } else if (outcome === 'unavailable' || outcome === 'not_linked') {
      shared = known;
    }
    if (mode === 'profile') {
      const currentListening =
        consentGeneration !== startConsentGen
          ? null
          : await deps.listening().catch(() => null);
      if (disposed) return 'unavailable';
      if (
        consentGeneration !== startConsentGen ||
        (currentListening !== null && currentListening !== 'on')
      ) {
        // On opt-out (seen before dispatch, after an HTTP error, or after
        // store), clear immediately and cancel retries on every path.
        latest = null;
        cancelRetries();
        again = true;
        return outcome;
      }
    }
    if (
      (outcome === 'unavailable' || outcome === 'failed') &&
      accountGeneration !== startAccountGen
    ) {
      if (mode === 'profile') latest = null;
      again = true;
      return outcome;
    }
    if (
      mode === 'clear' &&
      (accountGeneration !== startAccountGen ||
        consentGeneration !== startConsentGen)
    ) {
      again = true;
      return outcome;
    }
    if (outcome === 'failed' || outcome === 'unavailable') {
      if (mode === 'clear') {
        const currentListening = await deps.listening().catch(() => null);
        if (disposed) return 'unavailable';
        if (currentListening === 'never') {
          cancelRetries();
          return outcome;
        }
        if (currentListening === 'on') {
          again = true;
          return outcome;
        }
      }
      // A connection or rollout gap is retried as a failure is, not left to
      // the daily refresh; an unreconciled removal retries every minute.
      const retryMs =
        deps.retryDelayMs?.(account) ?? SLACK_INTEREST_SYNC_RETRY_MS;
      runIn(retryMs);
    }
    return outcome;
  };

  const once = async (): Promise<void> => {
    if (disposed) return;
    const startAccountGen = accountGeneration;
    const startConsentGen = consentGeneration;
    const account = await deps.account();
    if (disposed) return;
    if (accountGeneration !== startAccountGen) {
      latest = null;
      again = true;
      return;
    }
    if (account === undefined) {
      runIn(SLACK_INTEREST_SYNC_RETRY_MS);
      return;
    }
    if (account === null) {
      latest = null;
      resetReadRetries();
      return;
    }
    const sharedHere = shared?.account === account ? shared : null;
    const listening = await deps.listening();
    if (disposed) return;
    if (
      accountGeneration !== startAccountGen ||
      consentGeneration !== startConsentGen
    ) {
      latest = null;
      if (consentGeneration !== startConsentGen) {
        cancelRetries();
      }
      again = true;
      return;
    }
    if (listening !== 'on') {
      latest = null;
      cancelRetries();
    }
    // An install that never listened has nothing on the web: no work.
    if (listening === 'never') return;
    if (listening === 'off') {
      // Deletes the web copy once per run and account, also one an earlier
      // run left (listening turned off before a sync, or a failed push).
      const empty = hashOf([]);
      if (sharedHere?.hash === empty) {
        deps.reflected?.('deleted', account);
        return;
      }
      const outcome = await pushAndRecord(
        account,
        [],
        empty,
        startAccountGen,
        startConsentGen,
        'clear',
      );
      if (outcome === 'stored') deps.reflected?.('deleted', account);
      return;
    }
    const buildAbort = new AbortController();
    activeBuildAbort = buildAbort;
    let built: SlackInterestTermsBuild | 'superseded' | null;
    try {
      built = await deps.build(
        AbortSignal.any([stopController.signal, buildAbort.signal]),
      );
    } finally {
      if (activeBuildAbort === buildAbort) activeBuildAbort = null;
    }
    if (disposed) return;
    if (
      built === 'superseded' ||
      accountGeneration !== startAccountGen ||
      consentGeneration !== startConsentGen
    ) {
      // Account, consent, or block list changed while sources were being read:
      // never cache or share a superseded build, and never misclassify it as an
      // unreadable block list.
      latest = null;
      if (consentGeneration !== startConsentGen) {
        cancelRetries();
      }
      again = true;
      return;
    }
    if (built === null) {
      latest = null;
      const currentListening = await deps.listening().catch(() => null);
      if (disposed) return;
      if (currentListening !== null && currentListening !== 'on') {
        cancelRetries();
        again = true;
        return;
      }
      deps.log('Slack interest profile sync', { outcome: 'blocked_unread' });
      // An account change during the read already requested its own sync.
      const delay = BLOCK_LIST_RETRY_DELAYS_MS[readRetries];
      if (startAccountGen === accountGeneration && delay !== undefined)
        runIn(delay, 'readRetry');
      return;
    }
    // Recheck authoritative listening and account after the source reads before
    // caching or dispatching.
    const [currentListening, currentAccount] = await Promise.all([
      deps.listening(),
      deps.account(),
    ]);
    if (disposed) return;
    if (
      currentListening !== 'on' ||
      currentAccount !== account ||
      accountGeneration !== startAccountGen ||
      consentGeneration !== startConsentGen
    ) {
      latest = null;
      if (currentListening !== 'on' || consentGeneration !== startConsentGen) {
        cancelRetries();
      }
      again = true;
      return;
    }
    resetReadRetries();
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
    ) {
      deps.reflected?.('built', account);
      return;
    }
    const outcome = await pushAndRecord(
      account,
      terms,
      hash,
      startAccountGen,
      startConsentGen,
      'profile',
    );
    if (outcome === 'stored' && !again) {
      deps.reflected?.('built', account);
    }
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
        if (!disposed) {
          deps.log('Slack interest profile sync', { outcome: 'failed' });
          const currentListening = await deps.listening().catch(() => null);
          if (!disposed) {
            if (currentListening !== null && currentListening !== 'on') {
              latest = null;
              cancelRetries();
              if (currentListening === 'off') {
                await once().catch(() => undefined);
              }
            } else {
              runIn(SLACK_INTEREST_SYNC_RETRY_MS);
            }
          }
        }
      } finally {
        running = null;
        settleBuildWaiters();
        // The daily refresh, unless something sooner is due or disposed, so a
        // disk-only/split-worker reader still observes a later opt-in.
        if (!disposed) runIn(SLACK_INTEREST_SYNC_REFRESH_MS, 'daily');
      }
    })();
    return running;
  };

  runIn(SLACK_INTEREST_SYNC_START_DELAY_MS);

  return {
    request: () => runIn(SLACK_INTEREST_SYNC_DEBOUNCE_MS),
    accountChanged: () => {
      accountGeneration += 1;
      latest = null;
      activeBuildAbort?.abort();
      resetReadRetries();
      runIn(SLACK_INTEREST_SYNC_DEBOUNCE_MS);
    },
    consentChanged: (immediate = false) => {
      consentGeneration += 1;
      latest = null;
      if (immediate) {
        activeBuildAbort?.abort();
        cancelRetries();
        void syncNow();
      } else {
        resetReadRetries();
        runIn(SLACK_INTEREST_SYNC_DEBOUNCE_MS);
      }
    },
    invalidateLatest: () => {
      latest = null;
    },
    syncNow,
    currentTerms: () => {
      // A scoring call starts a sync at most every ten minutes, so an
      // unreadable block list never makes each call rebuild the profile.
      if (
        latest === null &&
        !disposed &&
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
    dispose: async (): Promise<void> => {
      disposed = true;
      activeBuildAbort?.abort();
      stopController.abort();
      timer?.handle.cancel();
      timer = null;
      latest = null;
      settleBuildWaiters();
      const inFlight = running;
      if (inFlight !== null) {
        const timeoutBox: { handle: { cancel(): void } | null } = {
          handle: null,
        };
        await Promise.race([
          inFlight.catch(() => undefined),
          new Promise<void>((resolve) => {
            timeoutBox.handle = deps.setTimeout(
              resolve,
              SLACK_INTEREST_DISPOSE_TIMEOUT_MS,
            );
          }),
        ]);
        timeoutBox.handle?.cancel();
      }
    },
  };
}
