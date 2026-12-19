import type {
  RemoteControlProviderUsageProjection,
  RemoteControlProviderUsageRefreshProvider,
} from '@canopy/protocol/remote-control/shell';
import type { AgentUsageOverview } from '@canopy/desktop-shared/types';
import { onAccountProxyInventoryChanged } from '../account-proxy/service';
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
  }) => Promise<void>;
  readonly refreshProviderUsage: (
    provider: RemoteControlProviderUsageRefreshProvider,
    options: { readonly joinInFlight: true },
  ) => Promise<void>;
}

export interface ProviderUsageReader {
  /** The projection the desktop's own provider host reads; no provider I/O. */
  load(): Promise<RemoteControlProviderUsageProjection>;
  /** Refresh one provider (joining a refresh already running), then load. */
  refresh(
    provider: RemoteControlProviderUsageRefreshProvider,
  ): Promise<RemoteControlProviderUsageProjection>;
}

function onProxyAccountsChanged(listener: () => void): () => void {
  const stopInventory = onAccountProxyInventoryChanged(listener);
  const stopRouting = subscribeAiCreditsRoutingModeChanges(listener);
  return (): void => {
    stopInventory();
    stopRouting();
  };
}

export function createProviderUsageReader(
  deps: ProviderUsageRefreshDeps,
): ProviderUsageReader {
  // The native path joins through `joinInFlight`; proxy reads join here, so
  // one Refresh per provider sent in parallel reaches the proxy once each.
  const proxyRefreshes = new Map<'claude' | 'codex', Promise<void>>();

  const refreshThroughProxy = (provider: 'claude' | 'codex'): Promise<void> => {
    const running = proxyRefreshes.get(provider);
    if (running) return running;
    const started = deps
      .refreshAccountProxyUsage({ interactive: true, provider })
      .finally((): void => {
        proxyRefreshes.delete(provider);
      });
    proxyRefreshes.set(provider, started);
    return started;
  };

  const load = async (): Promise<RemoteControlProviderUsageProjection> => {
    // A refresh can run without a daemon subscription. Watch both sources
    // across the lookup so a late reply never dates retired accounts as new.
    let generation = 0;
    const stop = onProxyAccountsChanged(() => {
      generation += 1;
    });
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const observed = generation;
        const proxy = await deps.accountProxySource();
        if (observed !== generation) continue;
        // Read native usage last, including any sign-in during the lookup.
        return projectRemoteControlProviderUsage(deps.usageOverview(), proxy);
      }
      throw new Error('Provider usage changed during the proxy lookup.');
    } finally {
      stop();
    }
  };

  return {
    load,
    async refresh(provider): Promise<RemoteControlProviderUsageProjection> {
      if (
        (provider === 'claude' || provider === 'codex') &&
        isRemoteControlProviderUsageServedByAccountProxy(
          provider,
          await deps.accountProxySource(),
        )
      ) {
        await refreshThroughProxy(provider);
      } else {
        await deps.refreshProviderUsage(provider, { joinInFlight: true });
      }
      return load();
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
      read: () => getProviderUsageReader().load(),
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
