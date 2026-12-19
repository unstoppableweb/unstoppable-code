import type {
  RemoteControlProviderUsageProjection,
  RemoteControlProviderUsageRefreshProvider,
} from '@canopy/protocol/remote-control/shell';
import type { AgentUsageOverview } from '@canopy/desktop-shared/types';
import {
  getAccountProxyUsageGeneration,
  onAccountProxyInventoryChanged,
} from '../account-proxy/service';
import {
  getAccountProxyPreferenceCommitRevision,
  onAccountProxyPreferencesCommitted,
} from '../account-proxy/preference-commits';
import { subscribeAiCreditsRoutingModeChanges } from '../agents/ai-credits-routing';
import { getObservabilityService } from '../observability';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDaemonOwnerSession } from '../canopy-runtime/electron-daemon-owner';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import { isCodexAccountTransitionDraining } from '../auth/codex-account-transition';
import {
  createProviderUsageDaemonRoute,
  createProviderUsageRouteSessions,
  createProviderUsageUnavailableError,
  selectDaemonProviderUsage,
  type ProviderUsageDaemonRoute,
} from './daemon-provider-usage-route';
import {
  isRemoteControlProviderUsageServedByAccountProxy,
  projectRemoteControlProviderUsage,
  readRemoteControlProviderUsageAccountProxySource,
  type RemoteControlProviderUsageAccountProxySource,
} from './provider-usage-projection';

/**
 * The curated provider quota projection and its refresh for Remote Control
 * controllers (CAN-7433): `provider-usage:load` and `provider-usage:refresh`.
 * The routing is the one the retired Portal refresh used: the account proxy's
 * accounts while the proxy serves the provider, otherwise the native sign-in.
 */
export interface ProviderUsageRefreshDeps {
  readonly usageOverview: () => AgentUsageOverview;
  readonly accountProxySource: () => Promise<RemoteControlProviderUsageAccountProxySource>;
  readonly refreshAccountProxyUsage: (options: {
    readonly interactive: true;
    readonly provider: 'claude' | 'codex';
    readonly signal?: AbortSignal;
  }) => Promise<void>;
  readonly refreshProviderUsage: (
    provider: RemoteControlProviderUsageRefreshProvider,
    options: { readonly joinInFlight: true },
  ) => Promise<void>;
}

export interface ProviderUsageReader {
  /** The projection the desktop's own provider host reads; no provider I/O. */
  load(signal?: AbortSignal): Promise<RemoteControlProviderUsageProjection>;
  /** Refresh one provider (joining a refresh already running), then load. */
  refresh(
    provider: RemoteControlProviderUsageRefreshProvider,
  ): Promise<RemoteControlProviderUsageProjection>;
}

function onProxyAccountsChanged(listener: () => void): () => void {
  const stopInventory = onAccountProxyInventoryChanged(listener);
  const stopRouting = subscribeAiCreditsRoutingModeChanges(listener);
  // The commit itself, before the proxy reconciles it: a lookup that
  // captured the old opt-in or routing is refused, not dated as current.
  const stopPreferences = onAccountProxyPreferencesCommitted(listener);
  return (): void => {
    stopInventory();
    stopRouting();
    stopPreferences();
  };
}

export function createProviderUsageReader(
  deps: ProviderUsageRefreshDeps,
): ProviderUsageReader {
  // The native path joins through `joinInFlight`; proxy reads join here, so
  // one Refresh per provider sent in parallel reaches the proxy once each.
  // Single-flight proxy refreshes keyed by `(provider, lane, generation,
  // preferenceCommitRevision)` so a same-server reconnect or routing change
  // never joins a retired refresh, and an active proxy refresh aborts
  // synchronously when a preference commit or inventory change overtakes it.
  const proxyRefreshes = new Map<string, Promise<void>>();

  const refreshThroughProxy = (
    provider: 'claude' | 'codex',
    connectionKey: string,
    generation: number,
    commitRevision: number,
  ): Promise<void> => {
    const key = `${provider}:${connectionKey}:gen=${generation}:rev=${commitRevision}`;
    const running = proxyRefreshes.get(key);
    if (running) return running;
    const controller = new AbortController();
    const stopAbortWatch = onProxyAccountsChanged(() => {
      controller.abort();
    });
    const started = deps
      .refreshAccountProxyUsage({
        interactive: true,
        provider,
        signal: controller.signal,
      })
      .finally((): void => {
        stopAbortWatch();
        if (proxyRefreshes.get(key) === started) proxyRefreshes.delete(key);
      });
    proxyRefreshes.set(key, started);
    return started;
  };

  const refreshLaneKey = (
    provider: RemoteControlProviderUsageRefreshProvider,
    source: RemoteControlProviderUsageAccountProxySource,
  ): string => {
    if (
      (provider === 'claude' || provider === 'codex') &&
      isRemoteControlProviderUsageServedByAccountProxy(provider, source)
    ) {
      const connection = source.status?.connection;
      return `proxy:${connection?.id ?? ''}:${connection?.url ?? ''}`;
    }
    return 'native';
  };

  const readStableProxySource = async (
    signal?: AbortSignal,
  ): Promise<RemoteControlProviderUsageAccountProxySource> => {
    if (signal?.aborted) throw createProviderUsageUnavailableError();
    // A refresh can run without a daemon subscription. Watch all account and
    // routing sources across the lookup so a late reply never dates retired
    // accounts as current or dispatches a refresh against a superseded source.
    let generation = 0;
    let unsubscribed = false;
    const stopProxy = onProxyAccountsChanged(() => {
      generation += 1;
    });
    const cleanup = (): void => {
      if (unsubscribed) return;
      unsubscribed = true;
      stopProxy();
      signal?.removeEventListener('abort', onAbort);
    };
    let rejectOnAbort: ((error: unknown) => void) | undefined;
    const onAbort = (): void => {
      cleanup();
      rejectOnAbort?.(createProviderUsageUnavailableError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (signal?.aborted) throw createProviderUsageUnavailableError();
        const observed = generation;
        const lookup = deps.accountProxySource();
        if (signal) void lookup.catch(() => undefined);
        const proxy = signal
          ? await new Promise<RemoteControlProviderUsageAccountProxySource>(
              (resolve, reject) => {
                rejectOnAbort = reject;
                if (signal.aborted) {
                  reject(createProviderUsageUnavailableError());
                  return;
                }
                lookup.then(resolve, reject);
              },
            )
          : await lookup;
        rejectOnAbort = undefined;
        if (signal?.aborted) throw createProviderUsageUnavailableError();
        if (observed !== generation) continue;
        return proxy;
      }
      throw createProviderUsageUnavailableError(
        new Error('Provider usage changed during the proxy lookup.'),
      );
    } finally {
      rejectOnAbort = undefined;
      cleanup();
    }
  };

  const load = async (
    signal?: AbortSignal,
  ): Promise<RemoteControlProviderUsageProjection> => {
    const proxy = await readStableProxySource(signal);
    // Read native usage last, including any sign-in during the lookup.
    return projectRemoteControlProviderUsage(deps.usageOverview(), proxy);
  };

  return {
    load,
    async refresh(provider): Promise<RemoteControlProviderUsageProjection> {
      // Keep one continuous subscription across lookup, dispatch and reply so
      // no commit can slip between `readStableProxySource()` and dispatch, and
      // track connection identity so proxy A -> proxy B switches re-refresh.
      let changeRevision = 0;
      const stopWatch = onProxyAccountsChanged(() => {
        changeRevision += 1;
      });
      try {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const revBeforeLookup = changeRevision;
          const genBeforeLookup = getAccountProxyUsageGeneration();
          const prefRevBeforeLookup = getAccountProxyPreferenceCommitRevision();
          const proxyBefore = await readStableProxySource();
          if (
            changeRevision !== revBeforeLookup ||
            getAccountProxyUsageGeneration() !== genBeforeLookup ||
            getAccountProxyPreferenceCommitRevision() !== prefRevBeforeLookup
          ) {
            continue;
          }
          const laneBefore = refreshLaneKey(provider, proxyBefore);
          const revBeforeRefresh = changeRevision;
          if (
            laneBefore !== 'native' &&
            (provider === 'claude' || provider === 'codex')
          ) {
            await refreshThroughProxy(
              provider,
              laneBefore,
              genBeforeLookup,
              prefRevBeforeLookup,
            );
          } else {
            await deps.refreshProviderUsage(provider, { joinInFlight: true });
          }
          const revAfterRefresh = changeRevision;
          const proxyAfter = await readStableProxySource();
          if (
            changeRevision !== revAfterRefresh ||
            changeRevision !== revBeforeRefresh ||
            getAccountProxyUsageGeneration() !== genBeforeLookup ||
            getAccountProxyPreferenceCommitRevision() !== prefRevBeforeLookup
          ) {
            continue;
          }
          const laneAfter = refreshLaneKey(provider, proxyAfter);
          // If routing flipped between proxy and native, switched from
          // proxy A to proxy B, or reconnected to the same server during the
          // refresh, refresh the newly active source rather than returning
          // stale cached data (CAN-9909).
          if (laneAfter !== laneBefore) continue;
          return projectRemoteControlProviderUsage(
            deps.usageOverview(),
            proxyAfter,
          );
        }
        throw createProviderUsageUnavailableError(
          new Error('Provider usage routing changed during refresh.'),
        );
      } finally {
        stopWatch();
      }
    },
  };
}

let reader: ProviderUsageReader | null = null;

/**
 * The overview the projection reads. After a native Codex sign-in change the
 * old account's Codex summary is withheld (an unknown entry) until usage of
 * the new one is read, so no load or refresh reply carries its email or
 * quotas (CAN-9909).
 */
function currentUsageOverview(): AgentUsageOverview {
  const service = getObservabilityService();
  const overview = service.getUsageOverview();
  return service.isCodexAccountUsagePending() ||
    isCodexAccountTransitionDraining()
    ? {
        ...overview,
        providers: overview.providers.filter(
          (summary) => summary.provider !== 'codex',
        ),
      }
    : overview;
}

/** The production reader over the observability service and account proxy. */
export function getProviderUsageReader(): ProviderUsageReader {
  reader ??= createProviderUsageReader({
    usageOverview: currentUsageOverview,
    accountProxySource: readRemoteControlProviderUsageAccountProxySource,
    refreshAccountProxyUsage: (options) =>
      getObservabilityService().refreshAccountProxyUsage(options),
    refreshProviderUsage: (provider, options) =>
      getObservabilityService().refreshProviderUsage(provider, options),
  });
  return reader;
}

let daemonRoute: ProviderUsageDaemonRoute | null = null;

/**
 * `provider-usage:load` through core-daemon (CAN-9909): main publishes the
 * projection {@link getProviderUsageReader} derives, and the daemon answers it.
 */
export function getProviderUsageDaemonRoute(): ProviderUsageDaemonRoute {
  daemonRoute ??= createProviderUsageDaemonRoute({
    source: {
      read: (signal) => getProviderUsageReader().load(signal),
      onChanged: (listener) =>
        getObservabilityService().subscribe((event) => {
          if (event.type === 'usage') listener();
        }),
      onSignInChanged: (listener) =>
        getObservabilityService().onCodexAccountUpdated(listener),
      onAccountsChanged: onProxyAccountsChanged,
    },
    sessions: createProviderUsageRouteSessions({
      selected: selectDaemonProviderUsage,
      connections: getElectronDaemonConnections,
      filesContext: getElectronDaemonFilesContext,
      sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
      health: {
        isLatched: () => getElectronDaemonHealth().isLatched(),
        enableConsumer: () =>
          getElectronDaemonHealth().setConsumerEnabled(
            'observability_reads',
            true,
          ),
        noteFallback: (reason) =>
          getElectronDaemonHealth().noteFallback('observability_reads', reason),
      },
      onLeaseActive: onElectronDaemonLeaseActive,
      adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
      isAnotherBuild: isAdmittedAnotherBuildDaemon,
    }),
    onReconnect: onElectronDaemonLeaseActive,
  });
  return daemonRoute;
}
