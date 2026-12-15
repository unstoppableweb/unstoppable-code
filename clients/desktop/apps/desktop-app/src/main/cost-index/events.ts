import {
  costScopeKey,
  type CostScopeRef,
  type CostUpdatedEvent,
} from '@canopy/protocol/cost-view';
import {
  followCostUpdatesOnDaemon,
  onCostDaemon,
} from '../lib/daemon-cost-read-route';

/*
 * The panels' watched scopes and cost updates, in Electron main (CAN-9905).
 * The cost index runs on core-daemon: a window's watch is forwarded as that
 * window's own watcher, and the daemon's `core.cost.updates` stream feeds the
 * listeners that push `cost:updated` to windows. Watches are a refresh hint
 * only, so a failed forward is dropped; the daemon's timer still refreshes.
 */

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
  ).catch(() => {
    // A hint: the daemon's own timer still refreshes the scope.
  });
}

/**
 * Follow once, on the first watch or at deferred startup, whichever comes first.
 */
export function startCostUpdates(): void {
  stopFollowing ??= followCostUpdatesOnDaemon({
    onItem: (event): void => {
      emitCostUpdated(event);
    },
    // The stream has no replay. Restore each window's hints and invalidate
    // each open scope once, including changes before the first attachment.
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
      /* A view cannot break another view's update. */
    }
  }
}

export function resetCostEventsForTest(): void {
  stopFollowing?.();
  stopFollowing = null;
  watches.clear();
  listeners.clear();
}
