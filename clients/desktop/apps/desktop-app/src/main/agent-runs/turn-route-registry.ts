import type { ChatTurnRootAcceptanceResult } from '@canopy/core-runtime/node/agent/session';
import type { WorkerAgentTurnOutcome } from '@canopy/protocol/canopy-core';
import type { TurnRouteLifecyclePort } from './turn-serving-ports';

/** The route state a dispatch keeps for its served run, where it keeps it today. */
export interface ServedRunRouteState {
  acceptTurnRoot(
    turnUserMessageId: string,
  ): Promise<ChatTurnRootAcceptanceResult>;
  drainEventsBeforeRemoval(): Promise<void>;
  onRemoved(): void;
  /** The run moved to a new session before its send (CAN-9961). */
  sessionReplaced?(): void;
  /** The run failed before its provider send; only the beginning handle reads it. */
  failedBeforeSend?(error: unknown): void;
  /** The worker's settle for the run; only the beginning handle calls it. */
  adoptSettle?(settle: (outcome: WorkerAgentTurnOutcome) => void): void;
}

export class UnknownServedRunError extends Error {
  constructor() {
    super('This served chat turn has no route state.');
    this.name = 'UnknownServedRunError';
  }
}

const servedRuns = new Map<string, ServedRunRouteState>();

/**
 * Registers a served run's route state; the returned release removes it,
 * and the run's settlement must call it on every path.
 */
export function registerServedRunRoute(
  turnRunId: string,
  state: ServedRunRouteState,
): () => void {
  if (servedRuns.has(turnRunId))
    throw new Error('A served run registers its route state once.');
  servedRuns.set(turnRunId, state);
  return (): void => {
    if (servedRuns.get(turnRunId) === state) servedRuns.delete(turnRunId);
  };
}

/**
 * Begins a served run with its route state registered first, and releases
 * the state when begin throws or the run settles, on every outcome (R11).
 */
export async function withServedRunRoute<
  Run extends { readonly settled: Promise<unknown> },
>(
  turnRunId: string,
  state: ServedRunRouteState,
  begin: () => Promise<Run>,
): Promise<Run> {
  const release = registerServedRunRoute(turnRunId, state);
  let run: Run;
  try {
    run = await begin();
  } catch (error) {
    release();
    throw error;
  }
  void run.settled.then(release, release);
  return run;
}

/** Whether this process serves that run; registered before its dispatch. */
export function hasServedRunRoute(turnRunId: string): boolean {
  return servedRuns.has(turnRunId);
}

/** How many served runs hold route state; zero once every run has ended. */
export function servedRunRouteCount(): number {
  return servedRuns.size;
}

function stateOf(turnRunId: string): ServedRunRouteState {
  const state = servedRuns.get(turnRunId);
  if (!state) throw new UnknownServedRunError();
  return state;
}

/** The in-process TurnRouteLifecyclePort (W14 R11). */
export const desktopTurnRouteLifecycle: TurnRouteLifecyclePort = {
  forRun: (turnRunId) => {
    const state = stateOf(turnRunId);
    return {
      acceptTurnRoot: (turnUserMessageId) =>
        state.acceptTurnRoot(turnUserMessageId),
      drainEventsBeforeRemoval: () => state.drainEventsBeforeRemoval(),
      onRemoved: () => state.onRemoved(),
      sessionReplaced: () => state.sessionReplaced?.(),
      failedBeforeSend: (error) => state.failedBeforeSend?.(error),
      adoptSettle: (settle) => state.adoptSettle?.(settle),
    };
  },
};
