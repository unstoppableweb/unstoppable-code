import {
  costScopeKey,
  type CostScopeRef,
  type CostUpdatedEvent,
} from '@canopy/protocol/cost-view';

/*
 * The cost index's watched scopes and its update listeners, in the daemon.
 * A watcher is one caller's own id (Electron main names one per window); a
 * caller only adds and removes its own watches, and the updates stream
 * carries every revised scope to each subscriber.
 */

const watches = new Map<string, Map<string, CostScopeRef>>();
const listeners = new Set<(event: CostUpdatedEvent) => void>();

/** Watchers and scopes a daemon keeps at most; more are dropped, not stored. */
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

/** Every watch whose watcher id starts with `prefix` (a closed connection's). */
export function dropCostScopeWatches(prefix: string): void {
  for (const watcherId of Array.from(watches.keys())) {
    if (watcherId.startsWith(prefix)) watches.delete(watcherId);
  }
}

export function isCostScopeWatched(scope: CostScopeRef): boolean {
  const key = costScopeKey(scope);
  return Array.from(watches.values()).some((scopes) => scopes.has(key));
}

/** One entry per scope any watcher shows. */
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
    } catch {
      /* A subscriber cannot break a committed refresh. */
    }
  }
}

export function resetCostEventsForTest(): void {
  watches.clear();
  listeners.clear();
}
