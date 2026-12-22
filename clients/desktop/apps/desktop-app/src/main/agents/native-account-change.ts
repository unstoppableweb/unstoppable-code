// Native account and subscription recovery tracking for AI Credits routing.
//
// Session-scoped AI Credits routing ("Use AI Credits" from the usage-limit
// banner) covers the limit of the account that hit it. When the user signs
// into a different Claude or Codex account, that limit no longer applies, so
// the routing must stop. This module records the last confirmed native
// account per billed provider in preferences, and the time it last changed.
// A fresh successful allowance read also records a separate fetch-start
// watermark. Main reads both synchronously on the routing path; the renderer
// reads the same preference to hide stale session routing. Persistent choices
// are never invalidated by allowance recovery.

import type { NativeAccountProvider } from '@canopy/desktop-shared/types';
import { providerAccountKey } from '@canopy/desktop-shared/ai-credits-routing-state';
import type { ConfirmedProviderAuthEvent } from '../auth/provider-auth-state';
import {
  readPreferencesFile,
  updatePreferencesFile,
} from '../lib/preferences-store';
import { broadcastPreferencesChanged } from '../lib/preferences-broadcast';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  canReconcileProviderQuotaReached,
  clearProviderQuotaReached,
  reconcileProviderQuotaReached,
  seedProviderQuotaRecovery,
  startQuotaObservation,
} from './ai-credits-quota-state';

type ConfirmedProviderAuthSubscribe = (
  listener: (event: ConfirmedProviderAuthEvent) => void,
) => () => void;

const changedAtByProvider = new Map<NativeAccountProvider, number>();
const restoredAtByProvider = new Map<NativeAccountProvider, number>();
/**
 * The last account seen per provider, in the observation's call path, for
 * the usage-limit lock's account check (CAN-9814).
 */
const seenAccountKeyByProvider = new Map<NativeAccountProvider, string>();
const accountChangeListeners = new Set<
  (provider: NativeAccountProvider) => void
>();

/**
 * Providers whose account change was recorded in this session, replayed to a
 * listener that subscribes later: tracking starts before the deferred
 * startup work subscribes, and the startup sign-in check can record a switch
 * made while the app was closed in between (CAN-9878 R4(b)).
 */
const changedThisSession = new Set<NativeAccountProvider>();

function deliverAccountChange(
  listener: (provider: NativeAccountProvider) => void,
  provider: NativeAccountProvider,
): void {
  try {
    listener(provider);
  } catch (error) {
    logMainProcessWarn(
      'native-account-change: account change listener failed',
      error instanceof Error ? error.message : String(error),
    );
  }
}

/**
 * Called once a confirmed sign-in to a different account than the recorded
 * one is recorded (CAN-9878 R4), after the switch released the usage-limit
 * latch, so a listener sees the new account. The recorded account persists,
 * so a switch made while the app was closed is seen at the first sign-in
 * observed after startup. A provider whose change was recorded in this
 * session before the listener subscribed is replayed to it at once, so the
 * listener's work must be idempotent. A listener must queue its work.
 * Returns the disposer.
 */
export function subscribeNativeAccountChange(
  listener: (provider: NativeAccountProvider) => void,
): () => void {
  accountChangeListeners.add(listener);
  for (const provider of Array.from(changedThisSession))
    deliverAccountChange(listener, provider);
  return () => {
    accountChangeListeners.delete(listener);
  };
}
// One chain serializes the seed and every read-compare-write, so account
// changes and allowance observations cannot overwrite each other.
let trackingChain: Promise<void> = Promise.resolve();

/**
 * When the provider's native account last changed to a different account,
 * in ms since epoch. `undefined` until a change is recorded.
 */
export function getNativeAccountChangedAt(
  provider: NativeAccountProvider,
): number | undefined {
  return changedAtByProvider.get(provider);
}

/**
 * The native account last seen for a provider in this session, else the
 * recorded one once the startup seed has read it (CAN-9814).
 */
export function peekNativeAccountKey(
  provider: NativeAccountProvider,
): string | undefined {
  return seenAccountKeyByProvider.get(provider);
}

/** Fetch-start watermark of the latest fresh, successful native allowance read. */
export function getNativeSubscriptionRestoredAt(
  provider: NativeAccountProvider,
): number | undefined {
  return restoredAtByProvider.get(provider);
}

async function seedChangedAt(): Promise<void> {
  const accounts = (await readPreferencesFile()).nativeProviderAccounts;
  for (const provider of ['claude', 'codex'] as const) {
    const recorded = accounts?.[provider];
    if (recorded) {
      if (!seenAccountKeyByProvider.has(provider))
        seenAccountKeyByProvider.set(provider, recorded.accountKey);
      // A cold daemon must not prevent seeding the local account facts.
      // Its own restore also presents both durable recovery watermarks.
      await seedProviderQuotaRecovery(provider, recorded).catch(() => {
        logMainProcessWarn('Could not seed provider quota recovery');
      });
    }
    const changedAt = accounts?.[provider]?.changedAt;
    if (changedAt !== undefined && !changedAtByProvider.has(provider)) {
      changedAtByProvider.set(provider, changedAt);
    }
    const restoredAt = accounts?.[provider]?.subscriptionRestoredAt;
    if (restoredAt !== undefined && !restoredAtByProvider.has(provider)) {
      restoredAtByProvider.set(provider, restoredAt);
    }
  }
}

async function recordConfirmedAccount(
  provider: NativeAccountProvider,
  accountKey: string,
  observedAt: number,
  clearRoutingCaches: () => void,
): Promise<void> {
  const outcome: { changedAt?: number } = {};
  await updatePreferencesFile((latest) => {
    delete outcome.changedAt;
    const accounts = latest.nativeProviderAccounts ?? {};
    const previous = accounts[provider];
    if (previous?.accountKey === accountKey) return null;
    // The first account observed after this shipped is a baseline, not a
    // change: no earlier account is known to compare it with.
    if (!previous) {
      return {
        nativeProviderAccounts: { ...accounts, [provider]: { accountKey } },
      };
    }
    const changedAt = observedAt;
    outcome.changedAt = changedAt;
    return {
      nativeProviderAccounts: {
        ...accounts,
        [provider]: { accountKey, changedAt },
      },
    };
  });
  const { changedAt } = outcome;
  if (changedAt === undefined) return;
  // Main's view first, so a renderer re-reading on the broadcast and the next
  // routing decision agree.
  changedAtByProvider.set(provider, changedAt);
  restoredAtByProvider.delete(provider);
  broadcastPreferencesChanged();
  try {
    await clearProviderQuotaReached(provider);
  } finally {
    // The account change has already committed. Invalidate routing even
    // when the daemon could not acknowledge the separate quota release.
    clearRoutingCaches();
    changedThisSession.add(provider);
    for (const listener of Array.from(accountChangeListeners))
      deliverAccountChange(listener, provider);
  }
}

/**
 * Reconcile only a fresh, successful, same-account subscription read. The
 * caller has already classified all applicable windows as available; neither
 * cached/error reads nor usage-fetch 429s call this path. Its fetch-start
 * watermark protects a routing choice made while the read was in flight.
 */
export async function recordNativeSubscriptionRestored(
  provider: NativeAccountProvider,
  accountKey: string,
  fetchStartedAt: number,
  isCurrentObservation: () => boolean,
): Promise<boolean> {
  if (
    !accountKey.trim() ||
    !Number.isFinite(fetchStartedAt) ||
    fetchStartedAt <= 0
  ) {
    return false;
  }
  // One clock (CAN-9814 rule 1): the read's start judges what it may release.
  const read = startQuotaObservation(fetchStartedAt);
  let recorded = false;
  let priorRestoredAt: number | undefined;
  trackingChain = trackingChain
    .then(async () => {
      if (
        !isCurrentObservation() ||
        !(await canReconcileProviderQuotaReached(provider, read))
      )
        return;
      await updatePreferencesFile((latest) => {
        recorded = false;
        const accounts = latest.nativeProviderAccounts ?? {};
        const previous = accounts[provider];
        if (
          (previous !== undefined && previous.accountKey !== accountKey) ||
          (previous?.subscriptionRestoredAt ?? 0) >= fetchStartedAt ||
          !isCurrentObservation()
        ) {
          return null;
        }
        priorRestoredAt = previous?.subscriptionRestoredAt;
        recorded = true;
        return {
          nativeProviderAccounts: {
            ...accounts,
            [provider]: {
              ...previous,
              accountKey,
              subscriptionRestoredAt: fetchStartedAt,
            },
          },
        };
      });
      if (!recorded) return;
      if (
        !isCurrentObservation() ||
        !(await reconcileProviderQuotaReached(provider, read))
      ) {
        // A newer observation or rejection arrived during the pending write.
        // Undo only our own watermark; never erase another newer read.
        await updatePreferencesFile((latest) => {
          const accounts = latest.nativeProviderAccounts ?? {};
          const current = accounts[provider];
          if (
            current?.accountKey !== accountKey ||
            current.subscriptionRestoredAt !== fetchStartedAt
          ) {
            return null;
          }
          const nextAccount = { ...current };
          delete nextAccount.subscriptionRestoredAt;
          if (priorRestoredAt !== undefined) {
            nextAccount.subscriptionRestoredAt = priorRestoredAt;
          }
          return {
            nativeProviderAccounts: {
              ...accounts,
              [provider]: nextAccount,
            },
          };
        });
        recorded = false;
        return;
      }
      restoredAtByProvider.set(provider, fetchStartedAt);
      broadcastPreferencesChanged();
    })
    .catch((error: unknown) => {
      recorded = false;
      logMainProcessWarn(
        `native-account-change: failed to record ${provider} subscription recovery`,
        error instanceof Error ? error.message : String(error),
      );
    });
  await trackingChain;
  return recorded;
}

/**
 * Record each confirmed native sign-in. A different account than the one last
 * recorded counts as a change for every connect source, so a switch made
 * while the app was closed is seen at startup. Sign-out is not a change.
 * `clearRoutingCaches` is injected so this module, which the routing path
 * reads, does not import `ai-credits-routing` back.
 */
export function startNativeAccountChangeTracking({
  subscribe,
  clearRoutingCaches,
}: {
  subscribe: ConfirmedProviderAuthSubscribe;
  clearRoutingCaches: () => void;
}): () => void {
  trackingChain = trackingChain.then(seedChangedAt).catch((error: unknown) => {
    logMainProcessWarn(
      'native-account-change: failed to read recorded accounts',
      error instanceof Error ? error.message : String(error),
    );
  });
  // Listeners run in the observation's call path: queue the work and return.
  return subscribe((event) => {
    const { provider } = event;
    const accountKey = providerAccountKey(event.status);
    if (accountKey === null) return;
    // Stamped now, not when the queued write runs, so routing chosen on the
    // new account in between is not judged older than the switch.
    const observedAt = Date.now();
    seenAccountKeyByProvider.set(provider, accountKey);
    trackingChain = trackingChain
      .then(() =>
        recordConfirmedAccount(
          provider,
          accountKey,
          observedAt,
          clearRoutingCaches,
        ),
      )
      .catch((error: unknown) => {
        logMainProcessWarn(
          `native-account-change: failed to record ${provider} account`,
          error instanceof Error ? error.message : String(error),
        );
      });
  });
}

/** Test seams: wait for queued observations, and forget recorded changes. */
export const nativeAccountChangeTestSeams = {
  whenIdle(): Promise<void> {
    return trackingChain;
  },
  reset(): void {
    changedAtByProvider.clear();
    restoredAtByProvider.clear();
    changedThisSession.clear();
    trackingChain = Promise.resolve();
  },
};
