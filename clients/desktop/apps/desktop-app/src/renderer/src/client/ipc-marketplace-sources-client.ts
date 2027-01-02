import {
  createIpcMarketplaceSourceAddSession,
  preSendAddRefusal,
} from './marketplace-source-add-session';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';
import { raiseActionFailure } from '@/stores/actionFailureStore';
import type {
  MarketplaceSource,
  MarketplaceSourcePluginInstallResult,
  MarketplaceSourceProgress,
  MarketplaceSourceRemoveResult,
  MarketplaceSourcesClient,
  MarketplaceSourcesSnapshot,
} from '@canopy/app-core/client';
import type {
  MarketplaceInfo,
  MarketplaceRemovalResult,
  PluginProvider,
  PluginsAPI,
  PluginsCache,
} from '@canopy/execution-engine/types/plugins';
import type { IPCResultWithAppError } from '@canopy/execution-engine/types/pipeline';
import {
  getCommittedMarketplaceEpoch,
  getCurrentMarketplaceCache,
  marketplaceSourceOperations,
  subscribeMarketplaceCachePatches,
  type MarketplaceCachePatcher,
  applyMarketplaceRemovalToMarketplaceCaches,
  applyMarketplaceUpsertToMarketplaceCaches,
  applyPluginsCacheToMarketplaceCaches,
  applyPluginUpdateToMarketplaceCaches,
} from '@/hooks/useMarketplaceList';
import {
  marketplaceProviderLabel,
  toMarketplaceSource,
  toMarketplaceSourcePlugin,
} from './marketplace-source-summary';

type MarketplaceSourcesPluginsApi = Pick<
  PluginsAPI,
  | 'loadMarketplaces'
  | 'refreshMarketplaces'
  | 'updateMarketplace'
  | 'removeMarketplace'
  | 'installPlugin'
  | 'onMarketplaceOperationProgress'
> &
  Partial<Pick<PluginsAPI, 'addMarketplace'>>;

export interface IpcMarketplaceSourcesCacheSync {
  readonly current?: () => PluginsCache | null;
  readonly subscribe?: (
    listener: (patch: MarketplaceCachePatcher) => void,
  ) => () => void;
  readonly cache: (
    next: PluginsCache,
    answer: 'refresh' | 'read',
  ) => PluginsCache;
  readonly upsert: (marketplace: MarketplaceInfo) => void;
  readonly remove: (id: string, result: MarketplaceRemovalResult) => void;
  readonly plugin: typeof applyPluginUpdateToMarketplaceCaches;
  readonly committedChanges: () => number;
}

const LIST_READ_ATTEMPTS = 3;

const DEFAULT_CACHE_SYNC: IpcMarketplaceSourcesCacheSync = {
  current: getCurrentMarketplaceCache,
  subscribe: subscribeMarketplaceCachePatches,
  cache: applyPluginsCacheToMarketplaceCaches,
  upsert: applyMarketplaceUpsertToMarketplaceCaches,
  remove: applyMarketplaceRemovalToMarketplaceCaches,
  plugin: applyPluginUpdateToMarketplaceCaches,
  committedChanges: getCommittedMarketplaceEpoch,
};

async function unwrap<T>(
  call: Promise<IPCResultWithAppError<T>>,
  fallback: string,
): Promise<T> {
  const result = await call;
  if (!result.success || result.data === undefined) {
    throw Object.assign(new Error(result.error || fallback), {
      appError: result.appError,
    });
  }
  return result.data;
}

export const MARKETPLACE_SELECTIONS_INCOMPLETE =
  "The marketplace was removed, but some saved plugin choices still list its plugins because they couldn't be updated. Try again to finish.";

export const MARKETPLACE_ADDED_BACK =
  'This marketplace was added back, so nothing changed. Saved plugin choices that list it are kept.';

function partialRemovalWarning(result: MarketplaceRemovalResult): string {
  const failed = (
    ['claude', 'codex'] as const satisfies readonly PluginProvider[]
  )
    .map((provider) => {
      const outcome = result.providerOutcomes[provider];
      return outcome.error
        ? `${marketplaceProviderLabel(provider)}: ${outcome.error}`
        : null;
    })
    .filter((line): line is string => line !== null);
  return failed.length > 0
    ? `Some providers still list this marketplace. ${failed.join(' ')}`
    : 'Some providers still list this marketplace.';
}

export function createIpcMarketplaceSourcesClient(
  plugins: MarketplaceSourcesPluginsApi,
  sync: IpcMarketplaceSourcesCacheSync = DEFAULT_CACHE_SYNC,
): MarketplaceSourcesClient {
  const addMarketplace = plugins.addMarketplace?.bind(plugins);
  const rows = new Map<string, MarketplaceInfo>();
  let lastCache: PluginsCache | null = null;
  let publishingRead = false;
  let mutationRevision = 0;
  let cacheOperations = marketplaceSourceOperations.getSnapshot();

  const remember = (marketplace: MarketplaceInfo): void => {
    rows.set(marketplace.id, marketplace);
  };

  const snapshotFrom = (cache: PluginsCache): MarketplaceSourcesSnapshot => {
    lastCache = cache;
    rows.clear();
    cache.marketplaces.forEach(remember);
    return {
      sources: cache.marketplaces
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(toMarketplaceSource),
      lastRefreshedAt: cache.lastRefreshed,
    };
  };

  const rowFor = async (sourceId: string): Promise<MarketplaceInfo> => {
    const cached = rows.get(sourceId);
    if (cached) return cached;
    snapshotFrom(
      await unwrap(plugins.loadMarketplaces(), 'Failed to load marketplaces'),
    );
    const loaded = rows.get(sourceId);
    if (!loaded) throw new Error('This marketplace is no longer available.');
    return loaded;
  };

  const readCurrent = async (): Promise<PluginsCache> => {
    for (let attempt = 0; attempt < LIST_READ_ATTEMPTS; attempt += 1) {
      const revision = mutationRevision;
      const committed = sync.committedChanges();
      const read = await unwrap(
        plugins.loadMarketplaces(),
        'Failed to load marketplaces',
      );
      if (
        revision === mutationRevision &&
        committed === sync.committedChanges()
      )
        return read;
    }
    throw new Error('Marketplaces changed while loading. Try again.');
  };

  return {
    operations: marketplaceSourceOperations,
    ...(addMarketplace
      ? {
          createAddSession: () =>
            createIpcMarketplaceSourceAddSession({
              add: addMarketplace,
              list: async () =>
                (
                  await unwrap(
                    plugins.loadMarketplaces(),
                    'Failed to load marketplaces',
                  )
                ).marketplaces,
              upsert: (marketplace) => {
                mutationRevision += 1;
                remember(marketplace);
                sync.upsert(marketplace);
              },
              operations: marketplaceSourceOperations,
              readSendRefusal: (error) =>
                preSendAddRefusal(
                  toAppError(resolveClientAppError(error)),
                  resolveIpcOperationFailure(error),
                ),
            }),
        }
      : {}),
    cachedSnapshot(): MarketplaceSourcesSnapshot | null {
      if (cacheOperations !== marketplaceSourceOperations.getSnapshot())
        return null;
      const cache = sync.current?.();
      return cache ? snapshotFrom(cache) : null;
    },
    async list(): Promise<MarketplaceSourcesSnapshot> {
      const read = await readCurrent();
      publishingRead = true;
      let cache: PluginsCache;
      try {
        cache = sync.cache(read, 'read');
      } finally {
        publishingRead = false;
      }
      cacheOperations = marketplaceSourceOperations.getSnapshot();
      return snapshotFrom(cache);
    },

    subscribeSnapshot(listener): () => void {
      return (
        sync.subscribe?.((patch) => {
          if (publishingRead) return;
          mutationRevision += 1;
          const base = lastCache ?? sync.current?.();
          if (base) listener(snapshotFrom(patch(base)));
        }) ?? ((): void => undefined)
      );
    },

    async refreshAll(): Promise<MarketplaceSourcesSnapshot> {
      const committed = sync.committedChanges();
      const cache = await unwrap(
        plugins.refreshMarketplaces('always'),
        'Failed to refresh marketplaces',
      );
      const current =
        committed !== sync.committedChanges()
          ? sync.cache(await readCurrent(), 'read')
          : sync.cache(cache, 'refresh');
      cacheOperations = marketplaceSourceOperations.getSnapshot();
      return snapshotFrom(current);
    },

    async update(sourceId): Promise<MarketplaceSource> {
      mutationRevision += 1;
      const marketplace = await unwrap(
        plugins.updateMarketplace(sourceId),
        'Failed to update marketplace',
      );
      mutationRevision += 1;
      remember(marketplace);
      sync.upsert(marketplace);
      return toMarketplaceSource(marketplace);
    },

    async remove(sourceId): Promise<MarketplaceSourceRemoveResult> {
      mutationRevision += 1;
      const removeSource = (): Promise<MarketplaceRemovalResult> =>
        unwrap(
          plugins.removeMarketplace(sourceId),
          'Failed to remove marketplace',
        );
      const result = await removeSource();
      mutationRevision += 1;
      sync.remove(sourceId, result);
      if (result.selectionsIncomplete)
        raiseActionFailure('page:customize', {
          source: 'marketplace-remove',
          message: MARKETPLACE_SELECTIONS_INCOMPLETE,
          retry: async (): Promise<void> => {
            const { marketplaces } = await unwrap(
              plugins.loadMarketplaces(),
              'Failed to load marketplaces',
            );
            if (marketplaces.some(({ id }) => id === sourceId)) {
              raiseActionFailure('page:customize', {
                source: 'marketplace-remove',
                message: MARKETPLACE_ADDED_BACK,
              });
              return;
            }
            if ((await removeSource()).selectionsIncomplete)
              throw new Error(MARKETPLACE_SELECTIONS_INCOMPLETE);
          },
        });
      if (result.marketplace === null) {
        rows.delete(sourceId);
        return { removed: true };
      }
      remember(result.marketplace);
      return {
        removed: false,
        source: toMarketplaceSource(result.marketplace),
        warning: partialRemovalWarning(result),
      };
    },

    async installPlugin(
      sourceId,
      pluginKey,
    ): Promise<MarketplaceSourcePluginInstallResult> {
      const marketplace = await rowFor(sourceId);
      const target = pluginKey.toLowerCase();
      const plugin = marketplace.plugins.find(
        (entry) => entry.name.toLowerCase() === target,
      );
      if (!plugin) throw new Error('This plugin is no longer available.');
      const result = await unwrap(
        plugins.installPlugin(
          sourceId,
          plugin.name,
          plugin.externalSource?.url ?? '',
        ),
        'Failed to install plugin.',
      );
      const installed =
        result.name === plugin.name
          ? result
          : {
              ...result,
              name: plugin.name,
              displayName: result.displayName ?? result.name,
            };
      remember({
        ...marketplace,
        plugins: marketplace.plugins.map((entry) =>
          entry === plugin ? installed : entry,
        ),
      });
      sync.plugin(sourceId, plugin.name, installed);
      const providerOutcomes: Partial<
        Record<PluginProvider, { installed: boolean; error?: string }>
      > = {};
      for (const provider of ['claude', 'codex'] as const) {
        const status = installed.globalInstallStatus?.[provider];
        if (status?.available) {
          providerOutcomes[provider] = {
            installed: status.installed,
            ...((status.installError ?? status.error)
              ? { error: status.installError ?? status.error }
              : {}),
          };
        }
      }
      return {
        sourceId,
        plugin: toMarketplaceSourcePlugin(installed),
        providerOutcomes,
      };
    },

    subscribeProgress(listener): () => void {
      if (typeof plugins.onMarketplaceOperationProgress !== 'function') {
        return () => undefined;
      }
      return plugins.onMarketplaceOperationProgress((progress) => {
        if (
          progress.operation !== 'refresh' &&
          progress.operation !== 'update' &&
          progress.operation !== 'remove'
        ) {
          return;
        }
        const mapped: MarketplaceSourceProgress = {
          operation: progress.operation,
          status: progress.status,
          message: progress.message,
          ...(progress.marketplaceId
            ? { sourceId: progress.marketplaceId }
            : {}),
          ...(progress.currentStep !== undefined
            ? { currentStep: progress.currentStep }
            : {}),
          ...(progress.totalSteps !== undefined
            ? { totalSteps: progress.totalSteps }
            : {}),
        };
        listener(mapped);
      });
    },
  };
}
