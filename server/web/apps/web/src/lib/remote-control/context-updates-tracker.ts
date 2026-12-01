import {
  contextActivityItemsFromSnapshot,
  contextCarryoverDeadline,
  contextCarryoverProjection,
  contextKeysWithUpdates,
  observeContextCarryover,
  startContextCarryover,
  type ContextActivitySnapshot,
  type ContextActivitySource,
  type ContextCarryoverState,
} from '@canopy/ui-app';
import {
  isSameWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';

/**
 * Other-context updates for the portal's footer scope switcher (CAN-3522).
 *
 * The portal has no ledger of its own operations, so this tracker applies the
 * shared carryover rules from `@canopy/ui-app` to the sidebar's snapshot rows
 * and owns the resulting state and the linger timer; the UI only subscribes.
 * A snapshot is authoritative only for the legs it was built from
 * (`sources`): while the Remote Control leg is withheld, desktop carryover is
 * left as it is and reconciled when that leg reports again. A missing
 * snapshot changes nothing. State is per tab and in memory only.
 */
export interface RemoteControlContextActivityInput {
  readonly enabled: boolean;
  readonly context: WorkspaceContext;
  readonly snapshot: ContextActivitySnapshot | null;
  /** Legs the snapshot fully represents. Empty means none: nothing vanishes. */
  readonly sources: readonly ContextActivitySource[];
}

export interface RemoteControlContextUpdatesClock {
  now(): number;
  /** Runs `run` after `delay` ms; the returned function cancels it. */
  schedule(run: () => void, delay: number): () => void;
}

export interface RemoteControlContextUpdatesTracker {
  update(input: RemoteControlContextActivityInput): void;
  /** Contexts with updates, keyed `'personal'` or by organization id. */
  getUpdates(): ReadonlySet<string>;
  subscribe(listener: () => void): () => void;
  /** Stops the linger timer; a later `update` resumes tracking. */
  dispose(): void;
}

const NO_UPDATES: ReadonlySet<string> = new Set();

const SYSTEM_CLOCK: RemoteControlContextUpdatesClock = {
  now: (): number => Date.now(),
  schedule: (run, delay): (() => void) => {
    const handle = setTimeout(run, delay);
    return (): void => clearTimeout(handle);
  },
};

function sameKeys(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): boolean {
  if (left.size !== right.size) return false;
  for (const key of left) if (!right.has(key)) return false;
  return true;
}

export function createRemoteControlContextUpdatesTracker(
  clock: RemoteControlContextUpdatesClock = SYSTEM_CLOCK,
): RemoteControlContextUpdatesTracker {
  const listeners = new Set<() => void>();
  let state: ContextCarryoverState | null = null;
  let updates: ReadonlySet<string> = NO_UPDATES;
  let cancelTimer: (() => void) | null = null;
  let lastInput: RemoteControlContextActivityInput | null = null;

  const clearTimer = (): void => {
    cancelTimer?.();
    cancelTimer = null;
  };

  const publish = (): void => {
    const now = clock.now();
    const next =
      state === null
        ? NO_UPDATES
        : contextKeysWithUpdates({
            groups: contextCarryoverProjection(state, now),
          });
    clearTimer();
    const deadline =
      state === null ? null : contextCarryoverDeadline(state, now);
    if (deadline !== null && deadline > now) {
      cancelTimer = clock.schedule((): void => {
        cancelTimer = null;
        publish();
      }, deadline - now);
    }
    if (sameKeys(next, updates)) return;
    updates = next;
    for (const listener of Array.from(listeners)) listener();
  };

  return {
    update(input): void {
      if (
        lastInput !== null &&
        lastInput.enabled === input.enabled &&
        lastInput.snapshot === input.snapshot &&
        isSameWorkspaceContext(lastInput.context, input.context) &&
        lastInput.sources.join() === input.sources.join()
      )
        return;
      lastInput = input;
      if (!input.enabled) {
        state = null;
        publish();
        return;
      }
      if (input.snapshot === null) return;
      const items = contextActivityItemsFromSnapshot(input.snapshot);
      const now = clock.now();
      state =
        state !== null && isSameWorkspaceContext(state.context, input.context)
          ? observeContextCarryover(
              state,
              items,
              now,
              new Set<string>(input.sources),
            )
          : startContextCarryover(input.context, items, now);
      publish();
    },
    getUpdates: (): ReadonlySet<string> => updates,
    subscribe(listener): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    dispose(): void {
      clearTimer();
      lastInput = null;
    },
  };
}
