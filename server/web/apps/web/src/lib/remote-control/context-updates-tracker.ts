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

export interface RemoteControlContextActivityInput {
  readonly enabled: boolean;
  readonly context: WorkspaceContext;
  readonly snapshot: ContextActivitySnapshot | null;
  readonly sources: readonly ContextActivitySource[];
}

export interface RemoteControlContextUpdatesClock {
  now(): number;
  schedule(run: () => void, delay: number): () => void;
}

export interface RemoteControlContextUpdatesTracker {
  update(input: RemoteControlContextActivityInput): void;
  getUpdates(): ReadonlySet<string>;
  subscribe(listener: () => void): () => void;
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
