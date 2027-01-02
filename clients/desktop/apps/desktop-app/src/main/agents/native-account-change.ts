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
const seenAccountKeyByProvider = new Map<NativeAccountProvider, string>();
const accountChangeListeners = new Set<
  (provider: NativeAccountProvider) => void
>();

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
let trackingChain: Promise<void> = Promise.resolve();

export function getNativeAccountChangedAt(
  provider: NativeAccountProvider,
): number | undefined {
  return changedAtByProvider.get(provider);
}

export function peekNativeAccountKey(
  provider: NativeAccountProvider,
): string | undefined {
  return seenAccountKeyByProvider.get(provider);
}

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
  changedAtByProvider.set(provider, changedAt);
  restoredAtByProvider.delete(provider);
  broadcastPreferencesChanged();
  try {
    await clearProviderQuotaReached(provider);
  } finally {
    clearRoutingCaches();
    changedThisSession.add(provider);
    for (const listener of Array.from(accountChangeListeners))
      deliverAccountChange(listener, provider);
  }
}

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
  return subscribe((event) => {
    const { provider } = event;
    const accountKey = providerAccountKey(event.status);
    if (accountKey === null) return;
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
