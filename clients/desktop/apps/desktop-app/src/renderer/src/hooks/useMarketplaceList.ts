import { createMarketplaceSourceOperations } from '@canopy/app-core/client';

export const marketplaceSourceOperations = createMarketplaceSourceOperations();

import { useState, useEffect, useCallback, useRef } from 'react';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';
import { isRemoteWindow } from '@/client/relay-call';
import type { ItemHarnessInstalls } from '@canopy/protocol/plugins';
import { CODEX_OFFICIAL_CATALOG_IDS } from '@canopy/ui-shared/lib/unified-plugin-entry';
import type {
  MarketplaceInfo,
  MarketplaceRemovalResult,
  PluginInfo,
  PluginsCache,
} from '@canopy/execution-engine/types/plugins';

interface UseMarketplaceListReturn {
  cache: PluginsCache | null;
  loading: boolean;
  error: string | null;
  progressMessage: string | null;
  reload: () => Promise<void>;
  refresh: (providerUpdates?: 'always' | 'if-stale') => Promise<void>;
  upsertMarketplace: (marketplace: MarketplaceInfo) => void;
  applyMarketplaceRemoval: (
    marketplaceId: string,
    result: MarketplaceRemovalResult,
  ) => void;
}

export type MarketplaceCachePatcher = (cache: PluginsCache) => PluginsCache;

let currentMarketplaceCache: PluginsCache | null = null;
let committedMarketplaceEpoch = 0;
let watchingInstalledItemChanges = false;

function noteCommittedMarketplaceChange(): void {
  committedMarketplaceEpoch += 1;
}

function watchInstalledItemChanges(): void {
  if (watchingInstalledItemChanges) return;
  const installedItems = window.installedItems;
  if (!installedItems) return;
  watchingInstalledItemChanges = true;
  installedItems.onChanged(noteCommittedMarketplaceChange);
}

export function getCurrentMarketplaceCache(): PluginsCache | null {
  return currentMarketplaceCache;
}

export function getCommittedMarketplaceEpoch(): number {
  watchInstalledItemChanges();
  return committedMarketplaceEpoch;
}

export function subscribeMarketplaceCachePatches(
  listener: (patch: MarketplaceCachePatcher) => void,
): () => void {
  marketplaceCacheSubscribers.add(listener);
  return () => {
    marketplaceCacheSubscribers.delete(listener);
  };
}

const marketplaceCacheSubscribers = new Set<
  (patch: MarketplaceCachePatcher) => void
>();

function publishToAllMarketplaceCaches(patch: MarketplaceCachePatcher): void {
  if (currentMarketplaceCache)
    currentMarketplaceCache = patch(currentMarketplaceCache);
  marketplaceCacheSubscribers.forEach((subscriber) => {
    subscriber(patch);
  });
}

function patchAllMarketplaceCaches(patch: MarketplaceCachePatcher): void {
  noteCommittedMarketplaceChange();
  publishToAllMarketplaceCaches(patch);
}

export function applyCodexCompatDisabledToMarketplaceCaches(
  marketplaceId: string,
  pluginName: string,
  disabled: boolean,
): void {
  const target = pluginName.toLowerCase();
  patchAllMarketplaceCaches((cache) => ({
    ...cache,
    marketplaces: cache.marketplaces.map((marketplace) =>
      marketplace.id !== marketplaceId
        ? marketplace
        : {
            ...marketplace,
            plugins: marketplace.plugins.map((plugin) =>
              plugin.name.toLowerCase() === target
                ? { ...plugin, codexCompatDisabled: disabled }
                : plugin,
            ),
          },
    ),
  }));
}

export function applyHarnessInstallsToMarketplaceCaches(
  marketplaceId: string,
  pluginName: string,
  harnessInstalls: ItemHarnessInstalls,
): void {
  const target = pluginName.toLowerCase();
  patchAllMarketplaceCaches((cache) => ({
    ...cache,
    marketplaces: cache.marketplaces.map((marketplace) =>
      marketplace.id !== marketplaceId
        ? marketplace
        : {
            ...marketplace,
            plugins: marketplace.plugins.map((plugin) =>
              plugin.name.toLowerCase() === target
                ? { ...plugin, harnessInstalls }
                : plugin,
            ),
          },
    ),
  }));
}

export function applyPluginUpdateToMarketplaceCaches(
  marketplaceId: string,
  marketplacePluginName: string,
  updated: PluginInfo,
): void {
  const target = marketplacePluginName.toLowerCase();
  patchAllMarketplaceCaches((cache) => ({
    ...cache,
    marketplaces: cache.marketplaces.map((marketplace) =>
      marketplace.id !== marketplaceId
        ? marketplace
        : {
            ...marketplace,
            plugins: marketplace.plugins.map((plugin) =>
              plugin.name.toLowerCase() === target ? updated : plugin,
            ),
          },
    ),
  }));
}

export function applyMarketplaceUpsertToMarketplaceCaches(
  marketplace: MarketplaceInfo,
): void {
  patchAllMarketplaceCaches((cache) => ({
    ...cache,
    marketplaces: [
      ...cache.marketplaces.filter((entry) => entry.id !== marketplace.id),
      marketplace,
    ],
  }));
}

export function applyMarketplaceRemovalToMarketplaceCaches(
  marketplaceId: string,
  result: MarketplaceRemovalResult,
): void {
  patchAllMarketplaceCaches((cache) => ({
    ...cache,
    marketplaces:
      result.marketplace === null
        ? cache.marketplaces.filter((entry) => entry.id !== marketplaceId)
        : [
            ...cache.marketplaces.filter((entry) => entry.id !== marketplaceId),
            result.marketplace,
          ],
  }));
}

let listingStatusEpoch: number | null = null;

export function applyPluginsCacheToMarketplaceCaches(
  next: PluginsCache,
  answer: 'refresh' | 'read',
): PluginsCache {
  const published = answer === 'refresh' ? next : withKeptListingStatus(next);
  if (answer === 'refresh') listingStatusEpoch = committedMarketplaceEpoch;
  currentMarketplaceCache = published;
  publishToAllMarketplaceCaches(() => published);
  return published;
}

function withKeptListingStatus(read: PluginsCache): PluginsCache {
  const current = currentMarketplaceCache;
  if (!current || listingStatusEpoch !== committedMarketplaceEpoch) return read;
  return {
    ...read,
    marketplaces: read.marketplaces.map((marketplace) => {
      const cached = CODEX_OFFICIAL_CATALOG_IDS.has(marketplace.id)
        ? current.marketplaces.find((entry) => entry.id === marketplace.id)
        : undefined;
      if (!cached) return marketplace;
      return {
        ...marketplace,
        plugins: marketplace.plugins.map((plugin) => {
          if (plugin.globalInstallStatus) return plugin;
          const target = plugin.name.toLowerCase();
          const status = cached.plugins.find(
            (entry) => entry.name.toLowerCase() === target,
          )?.globalInstallStatus;
          return status ? { ...plugin, globalInstallStatus: status } : plugin;
        }),
      };
    }),
  };
}

export interface UseMarketplaceListOptions {
  enabled?: boolean;
}

export function useMarketplaceList({
  enabled = true,
}: UseMarketplaceListOptions = {}): UseMarketplaceListReturn {
  const [cache, setCache] = useState<PluginsCache | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [progressMessage, setProgressMessage] = useState<string | null>(null);
  const requestGenerationRef = useRef(0);
  const cacheRevisionRef = useRef(0);

  const upsertMarketplace = useCallback((marketplace: MarketplaceInfo) => {
    applyMarketplaceUpsertToMarketplaceCaches(marketplace);
    cacheRevisionRef.current += 1;
    setCache((prev) => {
      const base: PluginsCache = prev ?? {
        version: 2,
        lastRefreshed: new Date().toISOString(),
        marketplaces: [],
      };
      return {
        ...base,
        lastRefreshed: new Date().toISOString(),
        marketplaces: [
          ...base.marketplaces.filter((entry) => entry.id !== marketplace.id),
          marketplace,
        ],
      };
    });
  }, []);

  const applyMarketplaceRemoval = useCallback(
    (marketplaceId: string, result: MarketplaceRemovalResult) => {
      applyMarketplaceRemovalToMarketplaceCaches(marketplaceId, result);
      cacheRevisionRef.current += 1;
      setCache((prev) => {
        if (!prev) return prev;
        const marketplaces =
          result.marketplace === null
            ? prev.marketplaces.filter((entry) => entry.id !== marketplaceId)
            : [
                ...prev.marketplaces.filter(
                  (entry) => entry.id !== marketplaceId,
                ),
                result.marketplace,
              ];
        return {
          ...prev,
          lastRefreshed: new Date().toISOString(),
          marketplaces,
        };
      });
    },
    [],
  );

  const loadState = useRef<'idle' | 'requested' | 'unavailable'>('idle');
  const load = useCallback(async () => {
    loadState.current = 'requested';
    const generation = ++requestGenerationRef.current;
    const revision = cacheRevisionRef.current;
    setLoading(true);
    setError(null);
    setProgressMessage('Loading cached marketplaces…');
    try {
      const result = await window.plugins.loadMarketplaces();
      if (
        generation !== requestGenerationRef.current ||
        revision !== cacheRevisionRef.current
      )
        return;
      if (result.success && result.data) {
        cacheRevisionRef.current += 1;
        setCache(applyPluginsCacheToMarketplaceCaches(result.data, 'read'));
      } else {
        loadState.current = 'idle';
        setError(result.error || 'Failed to load marketplaces');
      }
    } catch (err) {
      if (
        generation !== requestGenerationRef.current ||
        revision !== cacheRevisionRef.current
      )
        return;
      const failure = resolveIpcOperationFailure(err);
      loadState.current =
        failure?.status === 'unavailable' &&
        failure.retry.kind === 'same_request'
          ? 'unavailable'
          : 'idle';
      setError(String((err as Error)?.message || err));
    } finally {
      if (generation === requestGenerationRef.current) {
        setLoading(false);
        setProgressMessage(null);
      }
    }
  }, []);

  const refresh = useCallback(
    async (providerUpdates?: 'always' | 'if-stale') => {
      const release = marketplaceSourceOperations.acquire(null, 'update');
      if (!release) return;
      const generation = ++requestGenerationRef.current;
      const revision = cacheRevisionRef.current;
      const committed = getCommittedMarketplaceEpoch();
      setLoading(true);
      setError(null);
      setProgressMessage('Checking installed marketplaces…');
      try {
        const result =
          await window.plugins.refreshMarketplaces(providerUpdates);
        if (committed !== committedMarketplaceEpoch) {
          await load();
          return;
        }
        if (result.success && result.data) {
          cacheRevisionRef.current += 1;
          setCache(
            applyPluginsCacheToMarketplaceCaches(result.data, 'refresh'),
          );
        } else {
          setError(result.error || 'Failed to refresh marketplaces');
        }
      } catch (err) {
        if (
          generation !== requestGenerationRef.current ||
          revision !== cacheRevisionRef.current
        )
          return;
        setError(String((err as Error)?.message || err));
      } finally {
        release();
        if (generation === requestGenerationRef.current) {
          setLoading(false);
          setProgressMessage(null);
        }
      }
    },
    [load],
  );

  useEffect(() => {
    if (typeof window.plugins.onMarketplaceOperationProgress !== 'function') {
      return undefined;
    }
    return window.plugins.onMarketplaceOperationProgress((progress) => {
      if (progress.operation !== 'load' && progress.operation !== 'refresh') {
        return;
      }
      if (progress.status === 'running') {
        setLoading(true);
        setError(null);
        setProgressMessage(progress.message);
      } else if (progress.status === 'complete') {
        setProgressMessage(null);
        if (
          progress.operation === 'refresh' &&
          marketplaceSourceOperations.getSnapshot().refreshing
        ) {
          setLoading(false);
        } else {
          void load();
        }
      } else if (progress.status === 'error') {
        setLoading(false);
        setProgressMessage(null);
        setError(progress.message || 'Failed to refresh marketplaces');
      }
    });
  }, [load]);

  useEffect(() => {
    const subscriber = (patch: MarketplaceCachePatcher): void => {
      cacheRevisionRef.current += 1;
      setCache((prev) => {
        const base = prev ?? currentMarketplaceCache;
        return base ? patch(base) : prev;
      });
    };
    marketplaceCacheSubscribers.add(subscriber);
    return (): void => {
      marketplaceCacheSubscribers.delete(subscriber);
    };
  }, []);

  useEffect(() => {
    if (!enabled || cache !== null) return;
    if (loadState.current !== 'requested') void load();

    const service = window.api?.backgroundService;
    if (!service || isRemoteWindow()) return;
    let retried = false;
    return service.onStatusChanged(({ state }) => {
      if (state !== 'ok' || retried || loadState.current !== 'unavailable')
        return;
      retried = true;
      void load();
    });
  }, [cache, enabled, load]);

  useEffect(() => {
    if (!enabled) return;
    return window.installedItems?.onChanged(() => {
      void load();
    });
  }, [enabled, load]);

  return {
    cache,
    loading,
    error,
    progressMessage,
    reload: load,
    refresh,
    upsertMarketplace,
    applyMarketplaceRemoval,
  };
}
