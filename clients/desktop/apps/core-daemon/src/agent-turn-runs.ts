import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type CanopyStreamSink,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { HelperExecutionWorker } from '@canopy/core-runtime/node/agent/helpers';
import type { SignInExecutionWorker } from '@canopy/core-runtime/node/agent/sign-in';
import type {
  SubagentExecutionWorker,
  TurnControlWorker,
  TurnEventSink,
  TurnExecutionWorker,
} from '@canopy/core-runtime/node/agent/turns';
import { createWorkerAgentHandlers } from '@canopy/core-runtime/node/agent/worker-handlers';
import {
  WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_RUN_STREAM_DEFINITIONS,
  WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
  type WorkerAgentTurnEvent,
  type WorkerAgentTurnEventsParams,
} from '@canopy/protocol/canopy-core';

/*
 * The daemon's agent runs (CAN-6995 S5c-1, CAN-9909): `worker.agent.turn.run`
 * with its `worker.agent.turn.events` stream, and `worker.agent.subagent.run`,
 * on the agent worker's serving host. This is the only daemon module that
 * builds agent-run handlers. `worker.agent.turn.control` is served for the
 * running turns' question waits (CAN-9909 S2) and withdrawals, and
 * `worker.agent.turn.steer` for their steers (S1). Helper and sign-in runs
 * stay unregistered, as does the subagent events stream. The
 * daemon composes it only behind the agent host gate, and no build opens the
 * gate yet. A run is served only from its launch; the daemon has no staged
 * closure to serve one without it.
 */

// Turn and subagent runs, both from their launch, and the running turns'
// controls and steers.
const DAEMON_AGENT_TURN_RUN_DEFINITIONS = {
  ...WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS,
  ...WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
};
// The subagent events stream stays unregistered: no worker emits them yet.
const {
  'worker.agent.subagent.events': unservedSubagentEvents,
  ...DAEMON_AGENT_TURN_EVENT_DEFINITIONS
} = WORKER_AGENT_RUN_STREAM_DEFINITIONS;
void unservedSubagentEvents;

export {
  DAEMON_AGENT_TURN_RUN_DEFINITIONS,
  DAEMON_AGENT_TURN_EVENT_DEFINITIONS,
};

/** How many settled runs' envelopes stay for a late or resuming reader. */
export const DAEMON_AGENT_TURN_EVENT_RETAINED_RUNS = 64;

function runNotFoundError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'worker.agent.runNotFound',
    message: 'This agent worker has no such turn run.',
    retry: { kind: 'never' },
  });
}

function eventsExpiredError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.agent.eventsExpired',
    message: "This turn run's events are no longer kept.",
    retry: { kind: 'never' },
  });
}

interface LoggedRun {
  readonly events: WorkerAgentTurnEvent[];
  readonly listeners: Set<(event: WorkerAgentTurnEvent) => void>;
  terminal: boolean;
}

/**
 * Each run's envelopes, in order, for `worker.agent.turn.events`. A stream
 * opened with a cursor resumes after it; a cursor from another epoch, such
 * as a previous daemon start's, answers `eventsExpired`. Memory only: a
 * turn run does not outlive its daemon (S8a-1).
 */
class TurnEventLog {
  private readonly runs = new Map<string, LoggedRun>();
  private readonly settled: string[] = [];

  constructor(private readonly epoch: string) {}

  sink(turnRunId: string): TurnEventSink {
    // Pre-register the entry so serve() can subscribe before the first event.
    if (!this.runs.has(turnRunId)) {
      this.runs.set(turnRunId, {
        events: [],
        listeners: new Set(),
        terminal: false,
      });
    }
    return (event) => {
      const run = this.runs.get(turnRunId);
      if (!run || run.terminal) return Promise.resolve();
      run.events.push(event);
      if (event.kind === 'terminal') {
        run.terminal = true;
        this.retain(turnRunId);
      }
      for (const listener of [...run.listeners]) listener(event);
      return Promise.resolve();
    };
  }

  serve(
    params: WorkerAgentTurnEventsParams,
    context: CanopyHandlerContext,
    sink: CanopyStreamSink<WorkerAgentTurnEvent>,
  ): (() => void) | void {
    const cursor = params.cursor ?? null;
    if (cursor && cursor.daemonEpoch !== this.epoch) {
      sink.end('error', eventsExpiredError().payload);
      return;
    }
    const run = this.runs.get(params.turnRunId);
    if (!run) {
      sink.end(
        'error',
        (cursor ? eventsExpiredError() : runNotFoundError()).payload,
      );
      return;
    }
    const after = cursor?.sequence ?? -1;
    let open = true;
    const deliver = (event: WorkerAgentTurnEvent): void => {
      if (!open || event.sequence <= after || context.signal.aborted) return;
      if (
        sink.emitAt(
          { daemonEpoch: this.epoch, sequence: event.sequence },
          event,
        ) === null
      ) {
        open = false;
        return;
      }
      if (event.kind === 'terminal') {
        open = false;
        sink.end('completed');
      }
    };
    for (const event of run.events) deliver(event);
    if (!open) return;
    run.listeners.add(deliver);
    return () => {
      open = false;
      run.listeners.delete(deliver);
    };
  }

  private retain(turnRunId: string): void {
    this.settled.push(turnRunId);
    while (this.settled.length > DAEMON_AGENT_TURN_EVENT_RETAINED_RUNS) {
      const dropped = this.settled.shift();
      if (dropped !== undefined) this.runs.delete(dropped);
    }
  }
}

const unserved = (): Promise<never> =>
  Promise.reject(canopyCapabilityUnavailableError());

/**
 * The daemon's agent-run module over the agent worker's turns and subagents.
 * `epoch` names this start, so a cursor from another start is refused.
 */
export function createDaemonAgentTurnModule(options: {
  /** Without `control`, every turn control answers capability_unavailable. */
  readonly turns: TurnExecutionWorker & Partial<TurnControlWorker>;
  readonly subagents: SubagentExecutionWorker;
  readonly epoch: string;
}): RuntimeModule {
  const log = new TurnEventLog(options.epoch);
  const { instructions } = createWorkerAgentHandlers({
    loadHelpers: (): Promise<HelperExecutionWorker> => unserved(),
    loadSignInWorker: (): Promise<SignInExecutionWorker> => unserved(),
    loadRuns: () =>
      Promise.resolve({
        turns: options.turns,
        subagents: options.subagents,
        controls: {
          control: (params, signal, markDispatched) =>
            options.turns.control?.(params, signal, markDispatched) ??
            unserved(),
          steer: (params, signal) =>
            options.turns.steer?.(params, signal) ?? unserved(),
        },
      }),
    sinkFor: (turnRunId) => log.sink(turnRunId),
  });
  // Only the turn and subagent runs, turn control and steer are registered;
  // helper and sign-in instructions never reach a handler here.
  const {
    'worker.agent.helper.run': unservedHelper,
    'worker.agent.signIn.run': unservedSignIn,
    ...agentRuns
  } = instructions;
  void [unservedHelper, unservedSignIn];
  return defineRuntimeModule({
    name: 'worker.agent.turns',
    plane: 'worker',
    definitions: {
      queries: {},
      instructions: DAEMON_AGENT_TURN_RUN_DEFINITIONS,
      streams: DAEMON_AGENT_TURN_EVENT_DEFINITIONS,
    },
    handlers: {
      queries: {},
      instructions: agentRuns,
      streams: {
        'worker.agent.turn.events': (params, context, sink) =>
          Promise.resolve(log.serve(params, context, sink)),
      },
    },
  });
}
