import type { CatalogRecommendedConnectorsListResult } from '@canopy/protocol/canopy-core';
import type { RecommendedConnectorsClient } from '@canopy/app-core/client';

interface PortCache {
  readonly reads: Map<string, CatalogRecommendedConnectorsListResult>;
  generation: number;
  readonly stop: () => void;
}

const caches = new WeakMap<RecommendedConnectorsClient, PortCache>();
let lastGeneration = 0;

export type RecommendedConnectorsReadKind = 'list' | 'peek';

function cacheFor(port: RecommendedConnectorsClient): PortCache {
  const kept = caches.get(port);
  if (kept !== undefined) return kept;
  const reads = new Map<string, CatalogRecommendedConnectorsListResult>();
  const cache: PortCache = {
    reads,
    generation: ++lastGeneration,
    stop:
      port.onChange?.(() => {
        reads.clear();
        cache.generation = ++lastGeneration;
      }) ?? ((): void => {}),
  };
  caches.set(port, cache);
  return cache;
}

export function releaseRecommendedConnectorsCache(
  port: RecommendedConnectorsClient,
): void {
  const cache = caches.get(port);
  if (cache === undefined) return;
  caches.delete(port);
  cache.stop();
}

function readKey(
  kind: RecommendedConnectorsReadKind,
  filter: object | undefined,
): string {
  return `${kind}|${JSON.stringify(filter ?? {})}`;
}

export function cachedRecommendedConnectors(
  port: RecommendedConnectorsClient,
  kind: RecommendedConnectorsReadKind,
  filter: object | undefined,
): CatalogRecommendedConnectorsListResult | null {
  const reads = caches.get(port)?.reads;
  if (reads === undefined) return null;
  return (
    reads.get(readKey(kind, filter)) ??
    (kind === 'peek' ? reads.get(readKey('list', filter)) : undefined) ??
    null
  );
}

export function recommendedConnectorsReadGeneration(
  port: RecommendedConnectorsClient,
): number {
  return cacheFor(port).generation;
}

export function keepRecommendedConnectors(
  port: RecommendedConnectorsClient,
  kind: RecommendedConnectorsReadKind,
  filter: object | undefined,
  generation: number,
  value: CatalogRecommendedConnectorsListResult | null,
): void {
  const cache = caches.get(port);
  if (cache?.generation !== generation) return;
  const key = readKey(kind, filter);
  if (value === null) cache.reads.delete(key);
  else cache.reads.set(key, value);
}
