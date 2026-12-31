import {
  costScopeKey,
  type CostScopeRef,
  type CostUpdatedEvent,
} from '@canopy/protocol/cost-view';

const watches = new Map<string, Map<string, CostScopeRef>>();
const listeners = new Set<(event: CostUpdatedEvent) => void>();

const MAX_WATCHERS = 256;
const MAX_SCOPES_PER_WATCHER = 256;

export function watchCostScope(watcherId: string, scope: CostScopeRef): void {
  let scopes = watches.get(watcherId);
  if (scopes === undefined) {
    if (watches.size >= MAX_WATCHERS) return;
    scopes = new Map();
    watches.set(watcherId, scopes);
  }
  if (scopes.size >= MAX_SCOPES_PER_WATCHER) return;
  scopes.set(costScopeKey(scope), scope);
}

export function unwatchCostScope(watcherId: string, scope: CostScopeRef): void {
  const scopes = watches.get(watcherId);
  scopes?.delete(costScopeKey(scope));
  if (scopes?.size === 0) watches.delete(watcherId);
}

export function dropCostScopeWatches(prefix: string): void {
  for (const watcherId of Array.from(watches.keys())) {
    if (watcherId.startsWith(prefix)) watches.delete(watcherId);
  }
}

export function isCostScopeWatched(scope: CostScopeRef): boolean {
  const key = costScopeKey(scope);
  return Array.from(watches.values()).some((scopes) => scopes.has(key));
}

export function watchedCostScopes(): readonly CostScopeRef[] {
  const unique = new Map<string, CostScopeRef>();
  for (const scopes of Array.from(watches.values())) {
    for (const [key, scope] of Array.from(scopes.entries())) {
      unique.set(key, scope);
    }
  }
  return Array.from(unique.values());
}

export function onCostUpdated(
  listener: (event: CostUpdatedEvent) => void,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function emitCostUpdated(event: CostUpdatedEvent): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener(event);
    } catch {}
  }
}

export function resetCostEventsForTest(): void {
  watches.clear();
  listeners.clear();
}
