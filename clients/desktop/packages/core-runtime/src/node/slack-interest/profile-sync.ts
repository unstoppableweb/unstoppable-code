import { createHash } from 'node:crypto';
import type { SlackInterestTerm } from '@canopy/protocol/canopy-core';
import {
  sharedSlackInterestTerms,
  type LocalSlackInterestTerm,
  type SlackInterestTermsBuild,
} from './interest-terms';

export const SLACK_INTEREST_SYNC_DEBOUNCE_MS = 30_000;
export const SLACK_INTEREST_SYNC_START_DELAY_MS = 60_000;
export const SLACK_INTEREST_SYNC_REFRESH_MS = 24 * 60 * 60_000;
const SLACK_INTEREST_SYNC_UNCHANGED_MS = 20 * 60 * 60_000;
export const SLACK_INTEREST_SYNC_RETRY_MS = 10 * 60_000;
export const SLACK_INTEREST_REMOVAL_RETRY_MS = 60_000;
export const SLACK_INTEREST_REMOVAL_RETRY_MAX = 30;
const SLACK_INTEREST_DISPOSE_TIMEOUT_MS = 2_000;
const BLOCK_LIST_RETRY_DELAYS_MS = [5_000, 30_000, 120_000] as const;

export type SlackInterestPushOutcome =
  | 'stored'
  | 'not_linked'
  | 'unavailable'
  | 'failed';

export type SlackInterestListening = 'on' | 'off' | 'never';

const SLACK_INTEREST_SCORING_SYNC_GAP_MS = 10 * 60_000;

export interface SlackInterestSyncDeps {
  account(): Promise<string | null | undefined>;
  listening(): Promise<SlackInterestListening>;
  build(
    signal?: AbortSignal,
  ): Promise<SlackInterestTermsBuild | 'superseded' | null>;
  push(
    terms: readonly SlackInterestTerm[],
    account: string,
    signal?: AbortSignal,
  ): Promise<SlackInterestPushOutcome>;
  reflected?(what: 'built' | 'deleted', account: string): void;
  retryDelayMs?(account: string): number | undefined;
  now(): number;
  setTimeout(callback: () => void, ms: number): { cancel(): void };
  log(message: string, meta: Record<string, unknown>): void;
}

export interface SlackInterestSync {
  request(): void;
  accountChanged(): void;
  consentChanged?(immediate?: boolean): void;
  invalidateLatest?(): void;
  syncNow(): Promise<void>;
  currentTerms(): readonly LocalSlackInterestTerm[] | null;
  builtTerms(): Promise<readonly LocalSlackInterestTerm[] | null>;
  dispose(): Promise<void>;
}

function hashOf(terms: readonly SlackInterestTerm[]): string {
  return createHash('sha256').update(JSON.stringify(terms)).digest('hex');
}

export function createSlackInterestSync(
  deps: SlackInterestSyncDeps,
): SlackInterestSync {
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
  let timer: {
    readonly at: number;
    readonly readRetry: boolean;
    readonly handle: { cancel(): void };
  } | null = null;
  let running: Promise<void> | null = null;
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
    if (listening === 'never') return;
    if (listening === 'off') {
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
      const delay = BLOCK_LIST_RETRY_DELAYS_MS[readRetries];
      if (startAccountGen === accountGeneration && delay !== undefined)
        runIn(delay, 'readRetry');
      return;
    }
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
    settleBuildWaiters();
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
