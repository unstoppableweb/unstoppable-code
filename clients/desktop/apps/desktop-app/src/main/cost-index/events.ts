import {
  costScopeKey,
  type CostScopeRef,
  type CostUpdatedEvent,
} from '@canopy/protocol/cost-view';
import {
  followCostUpdatesOnDaemon,
  onCostDaemon,
} from '../lib/daemon-cost-read-route';

const watches = new Map<number, Map<string, CostScopeRef>>();
const listeners = new Set<(event: CostUpdatedEvent) => void>();
let stopFollowing: (() => void) | null = null;

function watcherId(windowId: number): string {
  return `window-${String(windowId)}`;
}

function forward(
  operation: 'core.cost.scope.watch' | 'core.cost.scope.unwatch',
  windowId: number,
  scope: CostScopeRef,
): void {
  void onCostDaemon(operation, (session) =>
    session.instruction(operation, { watcherId: watcherId(windowId), scope }),
  ).catch(() => {});
}

export function startCostUpdates(): void {
  if (stopFollowing) return;
  stopFollowing = followCostUpdatesOnDaemon({
    onItem: (event): void => {
      emitCostUpdated(event);
    },
    onAttached: (): void => {
      const open = new Map<string, CostScopeRef>();
      for (const [windowId, scopes] of Array.from(watches.entries())) {
        for (const [key, scope] of Array.from(scopes.entries())) {
          open.set(key, scope);
          forward('core.cost.scope.watch', windowId, scope);
        }
      }
      if (open.size > 0)
        emitCostUpdated({ scopes: Array.from(open.values()), revision: 0 });
    },
  });
}

export function watchCostScope(windowId: number, scope: CostScopeRef): void {
  let scopes = watches.get(windowId);
  if (scopes === undefined) {
    scopes = new Map();
    watches.set(windowId, scopes);
  }
  scopes.set(costScopeKey(scope), scope);
  startCostUpdates();
  forward('core.cost.scope.watch', windowId, scope);
}

export function unwatchCostScope(windowId: number, scope: CostScopeRef): void {
  const scopes = watches.get(windowId);
  if (scopes?.delete(costScopeKey(scope)) === true)
    forward('core.cost.scope.unwatch', windowId, scope);
  if (scopes?.size === 0) watches.delete(windowId);
}

export function dropCostScopeWatches(windowId: number): void {
  const scopes = watches.get(windowId);
  watches.delete(windowId);
  for (const scope of Array.from(scopes?.values() ?? []))
    forward('core.cost.scope.unwatch', windowId, scope);
}

export function isCostScopeWatched(scope: CostScopeRef): boolean {
  const key = costScopeKey(scope);
  return Array.from(watches.values()).some((scopes) => scopes.has(key));
}

export function watchedCostScopes(): readonly CostScopeRef[] {
  const unique = new Map<string, CostScopeRef>();
  for (const scopes of Array.from(watches.values()))
    for (const [key, scope] of Array.from(scopes.entries()))
      unique.set(key, scope);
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
