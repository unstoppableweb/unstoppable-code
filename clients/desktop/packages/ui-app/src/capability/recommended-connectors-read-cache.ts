import type { CatalogRecommendedConnectorsListResult } from '@canopy/protocol/canopy-core';
import type { RecommendedConnectorsClient } from '@canopy/app-core/client';

/**
 * The last recommendations read per port, so a Customize tab that mounts
 * shows them at once and reads again behind them instead of starting empty
 * (CAN-10195). Anything the port reports as changed (an account change, a
 * sign-in, a Not now, Undo or Use here) drops every kept read; web makes a
 * new port per account, so nothing crosses accounts there either. A host
 * that replaces its port calls `releaseRecommendedConnectorsCache` for the
 * old one, which drops its reads and its change subscription.
 */
interface PortCache {
  readonly reads: Map<string, CatalogRecommendedConnectorsListResult>;
  /** Changed by each drop, so a read that started before it isn't kept. */
  generation: number;
  readonly stop: () => void;
}

const caches = new WeakMap<RecommendedConnectorsClient, PortCache>();
/** Shared by every cache, so a cache made after a release starts on a new one. */
let lastGeneration = 0;

/** `list` binds the account later writes act for; `peek` never does. */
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

/** Drops what `port` answered and stops listening to it. */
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

/**
 * What the port last answered for `filter`. A cue (`peek`) may show what a
 * `list` read; a surface that writes only shows what a `list` read, since
 * that read set the account its writes act for.
 */
export function cachedRecommendedConnectors(
  port: RecommendedConnectorsClient,
  kind: RecommendedConnectorsReadKind,
  filter: object | undefined,
): CatalogRecommendedConnectorsListResult | null {
  // Reading never subscribes: a port nothing was kept for has no entry.
  const reads = caches.get(port)?.reads;
  if (reads === undefined) return null;
  return (
    reads.get(readKey(kind, filter)) ??
    (kind === 'peek' ? reads.get(readKey('list', filter)) : undefined) ??
    null
  );
}

/**
 * Call when a read starts; pass the result to `keepRecommendedConnectors`
 * when it lands, which keeps it only if nothing changed meanwhile.
 */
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
  // A port released since the read started keeps nothing.
  const cache = caches.get(port);
  if (cache?.generation !== generation) return;
  const key = readKey(kind, filter);
  // A failed read shows nothing, so nothing older is kept either.
  if (value === null) cache.reads.delete(key);
  else cache.reads.set(key, value);
}
