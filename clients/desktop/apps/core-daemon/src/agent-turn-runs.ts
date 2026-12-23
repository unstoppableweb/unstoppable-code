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
import {
  agentRunLaunchUnavailableError,
  type SubagentExecutionWorker,
  type TurnControlWorker,
  type TurnEventSink,
  type TurnExecutionWorker,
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
 * builds agent-run handlers. The daemon composes it behind the agent host
 * gate. Desktop turns use the chat host's admitted sends, with no staged
 * closure. Controls and steers address only the run the owner dispatched.
 * The subagent admission resolves the broker's reference into the portable
 * launch before the worker sees it.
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
  readonly listeners: Set<(event: WorkerAgentTurnEvent | null) => void>;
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
    // A new key cannot attach a second provider to a live or retained log.
    if (this.runs.has(turnRunId)) throw agentRunLaunchUnavailableError();
    const run: LoggedRun = {
      events: [],
      listeners: new Set(),
      terminal: false,
    };
    this.runs.set(turnRunId, run);
    return (event) => {
      if (run.terminal) return Promise.resolve();
      run.events.push(event);
      if (event.kind === 'terminal') {
        run.terminal = true;
        this.retain(turnRunId);
      }
      for (const listener of [...run.listeners]) listener(event);
      return Promise.resolve();
    };
  }

  assertLive(turnRunId: string): void {
    const run = this.runs.get(turnRunId);
    if (!run || run.terminal) throw runNotFoundError();
  }

  finish(turnRunId: string): void {
    const run = this.runs.get(turnRunId);
    if (!run || run.terminal) return;
    this.runs.delete(turnRunId);
    for (const listener of run.listeners) listener(null);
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
    const deliver = (event: WorkerAgentTurnEvent | null): void => {
      if (!event) {
        if (open) sink.end('error', runNotFoundError().payload);
        open = false;
        return;
      }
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
    if (run.terminal) {
      sink.end('completed');
      return;
    }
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
        turns: {
          run: async (params, signal, sink) => {
            try {
              return await options.turns.run(params, signal, sink);
            } finally {
              log.finish(params.turnRunId);
            }
          },
        },
        subagents: options.subagents,
        controls: {
          control: (params, signal, markDispatched) => {
            log.assertLive(params.turnRunId);
            return (
              options.turns.control?.(params, signal, markDispatched) ??
              unserved()
            );
          },
          steer: (params, signal) => {
            log.assertLive(params.turnRunId);
            return options.turns.steer?.(params, signal) ?? unserved();
          },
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
