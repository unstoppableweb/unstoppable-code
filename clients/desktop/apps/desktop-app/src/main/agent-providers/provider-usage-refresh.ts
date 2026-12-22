import type { WorkerAgentProviderUsageRefreshParams } from '@canopy/protocol/canopy-core';
import type { RemoteControlProviderUsageProjection } from '@canopy/protocol/remote-control/shell';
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
  type ProviderUsageSnapshotSource,
} from './daemon-provider-usage-route';
import {
  projectRemoteControlProviderUsage,
  readRemoteControlProviderUsageAccountProxySource,
  type RemoteControlProviderUsageAccountProxySource,
} from './provider-usage-projection';

/**
 * The curated provider quota projection and its refresh for Remote Control
 * controllers (CAN-7433): `provider-usage:load` and `provider-usage:refresh`,
 * and the desktop Usage surface's native refresh, `observability:refresh-usage`
 * (CAN-9905). The worker selects each read and main only performs it.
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
  /**
   * The observability service's own read. A routed (Remote Control) refresh
   * joins the newest one in flight; a native (desktop Usage) one starts a
   * newer auth check. Concurrent native refreshes of one provider share the
   * worker's single read.
   */
  readonly refreshProviderUsage: (
    provider: WorkerAgentProviderUsageRefreshParams['provider'],
    options: { readonly joinInFlight: boolean },
  ) => Promise<void>;
}

export interface ProviderUsageReader {
  /** The projection the desktop's own provider host reads; no provider I/O. */
  load(signal?: AbortSignal): Promise<RemoteControlProviderUsageProjection>;
  readQuota: NonNullable<ProviderUsageSnapshotSource['readQuota']>;
}

export function onProxyAccountsChanged(listener: () => void): () => void {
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
  const readStableProxySource = async (
    signal?: AbortSignal,
  ): Promise<RemoteControlProviderUsageAccountProxySource> => {
    if (signal?.aborted) throw createProviderUsageUnavailableError();
    // Watch account and routing sources across the lookup so a late reply never dates retired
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
    async readQuota(provider, source, signal, scope): Promise<void> {
      signal.throwIfAborted();
      // The daemon chooses the read. This port cannot switch to another
      // account source, return a projection or answer on a daemon outage.
      // A native refresh never reads the account proxy.
      if (
        scope === 'routed' &&
        source === 'proxy' &&
        (provider === 'claude' || provider === 'codex')
      ) {
        return deps.refreshAccountProxyUsage({
          interactive: true,
          provider,
          signal,
        });
      }
      // Antigravity's own sign-in is read by discovery on core-daemon; main
      // republishes the account it finds.
      if (
        (source === 'subscription' &&
          (provider === 'claude' ||
            provider === 'codex' ||
            provider === 'cursor' ||
            provider === 'antigravity')) ||
        (source === 'copilotQuota' && provider === 'copilot') ||
        (source === 'openCodeAccounts' && provider === 'opencode')
      ) {
        return deps.refreshProviderUsage(provider, {
          joinInFlight: scope === 'routed',
        });
      }
      throw createProviderUsageUnavailableError();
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
      readQuota: (provider, source, signal, scope) =>
        getProviderUsageReader().readQuota(provider, source, signal, scope),
      onChanged: (listener) =>
        getObservabilityService().subscribe((event) => {
          if (event.type === 'usage') listener();
        }),
      onSignInChanged: (listener) =>
        getObservabilityService().onCodexAccountUpdated(listener),
      onAccountsChanged: onProxyAccountsChanged,
      routingRevision: () =>
        `${getAccountProxyUsageGeneration()}:${getAccountProxyPreferenceCommitRevision()}`,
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
