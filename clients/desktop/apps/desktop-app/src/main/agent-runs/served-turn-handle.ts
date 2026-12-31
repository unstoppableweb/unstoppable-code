import type {
  CoreChatTurnRun,
  CoreChatTurnRunResult,
} from '@canopy/core-runtime/node/agent/turns';
import type { WorkerAgentTurnOutcome } from '@canopy/protocol/canopy-core';
import {
  withServedRunRoute,
  type ServedRunRouteState,
} from './turn-route-registry';
import type { ChatTurnRunHandle } from './turn-runs';

/** A served run ended before it was accepted, with no failure recorded in process. */
export class ServedTurnFailedError extends Error {
  constructor(readonly outcome: CoreChatTurnRunResult['status']) {
    super(
      outcome === 'cancelled'
        ? 'The chat turn was cancelled before it was sent.'
        : 'The chat turn failed before it was sent.',
    );
    this.name = 'ServedTurnFailedError';
  }
}

export class ServedTurnHostWorkError extends Error {
  constructor() {
    super('A served chat turn runs no provider work on the host.');
    this.name = 'ServedTurnHostWorkError';
  }
}

/**
 * Begins a served run (CAN-6995 S1b-2c). Its route state is registered
 * before the core begins and released on every way the run ends (R11). The
 * worker's pre-send failure is kept by this handle alone (E1): it never
 * crosses the worker boundary, and the registry holds no error.
 */
export async function beginServedTurnHandle(input: {
  readonly turnRunId: string;
  readonly route: ServedRunRouteState;
  readonly controller: AbortController;
  readonly begin: () => Promise<CoreChatTurnRun>;
  /** Registers the begun handle; the returned release runs when the run settles. */
  readonly onBegun?: (handle: ChatTurnRunHandle) => () => void;
}): Promise<ChatTurnRunHandle> {
  const { turnRunId, route, controller } = input;
  let failure: { readonly error: unknown } | undefined;
  let workerSettle: ((outcome: WorkerAgentTurnOutcome) => void) | undefined;
  const run = await withServedRunRoute(
    turnRunId,
    {
      acceptTurnRoot: (id) => route.acceptTurnRoot(id),
      drainEventsBeforeRemoval: () => route.drainEventsBeforeRemoval(),
      onRemoved: () => route.onRemoved(),
      sessionReplaced: () => route.sessionReplaced?.(),
      failedBeforeSend: (error) => {
        failure ??= { error };
      },
      adoptSettle: (settle) => {
        workerSettle = settle;
      },
    },
    input.begin,
  );
  const handle: ChatTurnRunHandle = {
    turnRunId,
    served: true,
    signal: controller.signal,
    execute: () => Promise.reject(new ServedTurnHostWorkError()),
    executeSync: () => {
      throw new ServedTurnHostWorkError();
    },
    // The worker prepares a served turn again itself.
    awaitsNewSession: () => false,
    prepareAgain: () => Promise.reject(new ServedTurnHostWorkError()),
    observe: () => {
      throw new ServedTurnHostWorkError();
    },
    accepted: () => undefined,
    // Ends the run as a staged run's settle does; before the worker has a
    // session, cancelling the run is the only way to end it.
    settle: (outcome) => {
      if (workerSettle) workerSettle(outcome);
      else controller.abort();
    },
    // As a staged run's: nothing ends a turn the provider already has.
    abandon: () => {
      if (!workerSettle) controller.abort();
    },
    untilAccepted: async () => {
      const outcome = await (run.accepted ?? run.settled);
      // The worker adopts its settle in the send's own tick, and the marker is
      // written only after it: either one means the provider has the prompt,
      // so the dispatch stands whatever failed since (CAN-9964).
      if (
        outcome === 'accepted' ||
        outcome.status === 'accept_failed' ||
        workerSettle
      )
        return;
      if (failure) throw failure.error;
      throw new ServedTurnFailedError(outcome.status);
    },
  };
  const release = input.onBegun?.(handle);
  if (release) void run.settled.then(release, release);
  return handle;
}
