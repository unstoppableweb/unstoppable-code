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

export interface ProviderUsageRefreshDeps {
  readonly usageOverview: () => AgentUsageOverview;
  readonly accountProxySource: () => Promise<RemoteControlProviderUsageAccountProxySource>;
  readonly refreshAccountProxyUsage: (options: {
    readonly interactive: true;
    readonly provider: 'claude' | 'codex';
    readonly signal: AbortSignal;
  }) => Promise<void>;
  readonly refreshProviderUsage: (
    provider: WorkerAgentProviderUsageRefreshParams['provider'],
    options: { readonly joinInFlight: boolean },
  ) => Promise<void>;
}

export interface ProviderUsageReader {
  load(signal: AbortSignal): Promise<RemoteControlProviderUsageProjection>;
  readQuota: ProviderUsageSnapshotSource['readQuota'];
}

export function onProxyAccountsChanged(listener: () => void): () => void {
  const stopInventory = onAccountProxyInventoryChanged(listener);
  const stopRouting = subscribeAiCreditsRoutingModeChanges(listener);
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
    signal: AbortSignal,
  ): Promise<RemoteControlProviderUsageAccountProxySource> => {
    if (signal.aborted) throw createProviderUsageUnavailableError();
    let generation = 0;
    let unsubscribed = false;
    const stopProxy = onProxyAccountsChanged(() => {
      generation += 1;
    });
    const cleanup = (): void => {
      if (unsubscribed) return;
      unsubscribed = true;
      stopProxy();
      signal.removeEventListener('abort', onAbort);
    };
    let rejectOnAbort: ((error: unknown) => void) | undefined;
    const onAbort = (): void => {
      cleanup();
      rejectOnAbort?.(createProviderUsageUnavailableError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (signal.aborted) throw createProviderUsageUnavailableError();
        const observed = generation;
        const lookup = deps.accountProxySource();
        void lookup.catch(() => undefined);
        const proxy =
          await new Promise<RemoteControlProviderUsageAccountProxySource>(
            (resolve, reject) => {
              rejectOnAbort = reject;
              if (signal.aborted) {
                reject(createProviderUsageUnavailableError());
                return;
              }
              lookup.then(resolve, reject);
            },
          );
        rejectOnAbort = undefined;
        if (signal.aborted) throw createProviderUsageUnavailableError();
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
    signal: AbortSignal,
  ): Promise<RemoteControlProviderUsageProjection> => {
    const proxy = await readStableProxySource(signal);
    return projectRemoteControlProviderUsage(deps.usageOverview(), proxy);
  };

  return {
    load,
    async readQuota(provider, source, signal, scope): Promise<void> {
      signal.throwIfAborted();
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
