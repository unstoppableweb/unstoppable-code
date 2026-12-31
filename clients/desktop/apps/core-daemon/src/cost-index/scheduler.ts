import { costScopeKey, type CostScopeRef } from '@canopy/protocol/cost-view';
import type { CostInternalTrigger } from '@canopy/desktop-shared/lib/cost-read/types';

/** Every pass checks audit growth this often (Ruling 15:13 b: the 60 s timer). */
export const COST_INDEX_IDLE_INTERVAL_MS = 60 * 1000;
/** While a view shows a scope, growth reaches it this soon. */
export const COST_INDEX_WATCHED_INTERVAL_MS = 5 * 1000;
/** A lifecycle operation's own refresh waits out a burst of them. */
const LIFECYCLE_DEBOUNCE_MS = 1000;

export interface CostSchedulerDependencies {
  readonly refreshInternal: (
    trigger: CostInternalTrigger,
    scope?: CostScopeRef,
  ) => Promise<unknown>;
  readonly hasAuditGrowth: () => Promise<boolean>;
  /** The scopes a view shows now. */
  readonly watchedScopes: () => readonly CostScopeRef[];
  readonly idleIntervalMs?: number;
  readonly watchedIntervalMs?: number;
}

export interface CostIndexScheduler {
  /** A lifecycle operation changed what the index holds: refresh soon. */
  schedule(): void;
  dispose(): void;
}

/**
 * The daemon's cost index cadence. Electron main sends no hints (Ruling 15:13
 * b), so the index watches the audit directory itself:
 *
 * - a first full pass when the scheduler starts;
 * - every minute, a full pass when an audit day file grew;
 * - while a view shows a scope, every few seconds, a scoped pass of each shown
 *   entry when the audit grew, so a finished turn reaches the panel promptly;
 * - after an archive, restore or retire, one debounced full pass.
 */
export function createCostIndexScheduler(
  dependencies: CostSchedulerDependencies,
): CostIndexScheduler {
  let disposed = false;
  let idleRunning = false;
  let watchedRunning = false;
  let lifecycleTimer: ReturnType<typeof setTimeout> | null = null;

  const refresh = (
    trigger: CostInternalTrigger,
    scope?: CostScopeRef,
  ): Promise<void> => {
    if (disposed) return Promise.resolve();
    return dependencies.refreshInternal(trigger, scope).then(
      () => undefined,
      () => {
        // Background index maintenance must not destabilize the daemon.
      },
    );
  };

  void refresh('startup');

  const idleTimer = setInterval((): void => {
    if (disposed || idleRunning) return;
    idleRunning = true;
    void dependencies
      .hasAuditGrowth()
      .then(async (hasGrowth): Promise<void> => {
        if (!hasGrowth) return;
        await refresh('idle');
      })
      .catch(() => {
        // A later interval retries; nothing logged can carry audit content.
      })
      .finally((): void => {
        idleRunning = false;
      });
  }, dependencies.idleIntervalMs ?? COST_INDEX_IDLE_INTERVAL_MS);
  idleTimer.unref?.();

  const watchedTimer = setInterval((): void => {
    if (disposed || watchedRunning || idleRunning) return;
    const watched = dependencies
      .watchedScopes()
      .filter((scope) => scope.kind === 'entry');
    if (watched.length === 0) return;
    watchedRunning = true;
    void dependencies
      .hasAuditGrowth()
      .then(async (hasGrowth): Promise<void> => {
        if (!hasGrowth) return;
        const seen = new Set<string>();
        for (const scope of watched) {
          const key = costScopeKey(scope);
          if (seen.has(key)) continue;
          seen.add(key);
          await refresh('turn', scope);
        }
      })
      .catch(() => undefined)
      .finally((): void => {
        watchedRunning = false;
      });
  }, dependencies.watchedIntervalMs ?? COST_INDEX_WATCHED_INTERVAL_MS);
  watchedTimer.unref?.();

  return {
    schedule(): void {
      if (disposed) return;
      if (lifecycleTimer !== null) clearTimeout(lifecycleTimer);
      lifecycleTimer = setTimeout((): void => {
        lifecycleTimer = null;
        void refresh('idle');
      }, LIFECYCLE_DEBOUNCE_MS);
      lifecycleTimer.unref?.();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearInterval(idleTimer);
      clearInterval(watchedTimer);
      if (lifecycleTimer !== null) clearTimeout(lifecycleTimer);
      lifecycleTimer = null;
    },
  };
}
