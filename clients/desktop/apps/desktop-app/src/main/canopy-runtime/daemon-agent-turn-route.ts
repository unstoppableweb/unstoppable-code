import { setTimeout as delay } from 'node:timers/promises';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  agentRunLaunchUnavailableError,
  type TurnEventSink,
} from '@canopy/core-runtime/node/agent/turns';
import type { WorkerAgentTurnForwarder } from '@canopy/core-runtime/node/agent/worker-handlers';
import type { WorkerAgentTurnRunResult } from '@canopy/protocol/canopy-core';
import type { ElectronDaemonOwnerClient } from './electron-daemon-owner';

export const DAEMON_AGENT_TURN_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** The owner client calls this route makes; tests inject a fake. */
export type DaemonAgentTurnOwnerClient = Pick<
  ElectronDaemonOwnerClient,
  'instruction' | 'openStream'
>;

export interface DaemonAgentTurnRouteOptions {
  /**
   * Whether main staged or serves this run. Read before anything is sent:
   * such a run is never forwarded.
   */
  readonly mainOwnsRun: (turnRunId: string) => Promise<boolean>;
  readonly owner?: () => Promise<DaemonAgentTurnOwnerClient>;
  readonly platform?: () => PlatformOperatingSystem | null;
  /** The pause between stream opens that raced the run's registration. */
  readonly retryDelayMs?: number;
  /**
   * How long a stream that ended as runNotFound waits for the run's own
   * answer, which the daemon sends right after it closes the stream.
   */
  readonly lostAnswerGraceMs?: number;
}

const STREAM_OPEN_ATTEMPTS = 50;

async function productionOwner(): Promise<DaemonAgentTurnOwnerClient> {
  return (
    await import('./electron-daemon-owner')
  ).getDaemonPipelineOwnerClient();
}

function isRunNotFound(error: unknown): boolean {
  return (
    error instanceof CanopyClientError &&
    error.payload.code === 'worker.agent.runNotFound'
  );
}

/** A daemon refusal stays typed; anything else is an unavailable route. */
function typed(error: unknown): never {
  if (error instanceof CanopyClientError)
    throw new CanopyOperationError(error.payload);
  if (error instanceof CanopyOperationError) throw error;
  throw canopyCapabilityUnavailableError();
}

/** The promise's value if it fulfills within `ms`, else undefined. */
async function withinGrace<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | undefined> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      promise.then(
        (value) => value,
        () => undefined,
      ),
      delay(ms, undefined, { signal: timer.signal }).catch(() => undefined),
    ]);
  } finally {
    timer.abort();
  }
}

// Opening the stream can race the instruction's registration. Only retry
// the read, only before the first frame, and only while the instruction is
// still running. Never replay a provider send.
async function receive(
  client: DaemonAgentTurnOwnerClient,
  turnRunId: string,
  signal: AbortSignal,
  sink: TurnEventSink,
  instructionSettled: () => boolean,
  retryDelayMs: number,
): Promise<number> {
  let count = 0;
  let terminal = false;
  for (let attempt = 0; attempt < STREAM_OPEN_ATTEMPTS; attempt++) {
    signal.throwIfAborted();
    try {
      const stream = await client.openStream(
        'worker.agent.turn.events',
        { turnRunId },
        { signal },
      );
      try {
        for await (const frame of stream.frames) {
          if (frame.kind === 'end') {
            if (frame.error) throw new CanopyClientError(frame.error);
            if (frame.outcome === 'completed' && terminal) return count;
            break;
          }
          if (
            terminal ||
            frame.item.turnRunId !== turnRunId ||
            frame.item.sequence !== count
          )
            throw canopyCapabilityUnavailableError();
          await sink(frame.item);
          count++;
          terminal = frame.item.kind === 'terminal';
        }
        throw canopyCapabilityUnavailableError();
      } finally {
        stream.close();
      }
    } catch (error) {
      if (count || !isRunNotFound(error) || instructionSettled()) throw error;
      await delay(retryDelayMs, undefined, { signal });
    }
  }
  throw canopyCapabilityUnavailableError();
}

/**
 * CAN-9909: `worker.agent.turn.run`, `.steer` and `.control` for the turns
 * core-daemon owns, over the leased owner connection. A run is forwarded
 * only when it carries a portable launch and the daemon send's receipt and
 * main neither staged nor serves it; its steers and controls follow it while
 * it runs. Every other turn stays on main's in-process worker. Nothing that
 * was forwarded falls back in process.
 */
export function daemonAgentTurnInstructions(
  sinkFor: (id: string) => TurnEventSink | null,
  options: DaemonAgentTurnRouteOptions,
): WorkerAgentTurnForwarder {
  const owner = options.owner ?? productionOwner;
  const platform = options.platform ?? hostPlatformOperatingSystem;
  const retryDelayMs = options.retryDelayMs ?? 50;
  const lostAnswerGraceMs = options.lostAnswerGraceMs ?? 2_000;
  /** The runs this forwarder carries now, by turn run id. */
  const forwarded = new Set<string>();
  const client = async (): Promise<DaemonAgentTurnOwnerClient> => {
    const os = platform();
    if (!os || !DAEMON_AGENT_TURN_PLATFORMS[os])
      throw canopyCapabilityUnavailableError();
    return owner();
  };
  const forward = async <T>(
    send: (connected: DaemonAgentTurnOwnerClient) => Promise<T>,
  ): Promise<T> => {
    try {
      return await send(await client());
    } catch (error) {
      return typed(error);
    }
  };
  return {
    ownsRun: async (params) =>
      params.launch !== undefined &&
      params.admission !== undefined &&
      !forwarded.has(params.turnRunId) &&
      !(await options.mainOwnsRun(params.turnRunId)),
    ownsLiveRun: (turnRunId) => forwarded.has(turnRunId),
    run: async (params, context) => {
      // Claimed with no await before the add: a duplicate dispatch of a live
      // run is refused and never clears that run's routing entry.
      if (forwarded.has(params.turnRunId))
        throw agentRunLaunchUnavailableError();
      const sink = sinkFor(params.turnRunId);
      if (!sink) throw agentRunLaunchUnavailableError();
      forwarded.add(params.turnRunId);
      try {
        return await forward(async (connected) => {
          const lifetime = new AbortController();
          const signal = AbortSignal.any([lifetime.signal, context.signal]);
          // The first failure wins: a daemon refusal or a lost result keeps
          // its own code, and a broken stream is never hidden behind the
          // cancellation it caused.
          let failure: { readonly error: unknown } | undefined;
          const fail = (error: unknown): never => {
            failure ??= { error };
            lifetime.abort();
            throw error;
          };
          let settled = false;
          const answered = connected
            .instruction('worker.agent.turn.run', params, {
              metadata: context.metadata,
              signal,
              markDispatched: context.markDispatched,
            })
            .finally(() => {
              settled = true;
            });
          const instruction = answered.catch(fail);
          let delivered = 0;
          // A run whose host ended it without a terminal envelope closes its
          // stream as runNotFound before the instruction answers. The
          // daemon's failed result for exactly the events delivered is then
          // the real outcome, not the stream's runNotFound.
          let lost: WorkerAgentTurnRunResult | undefined;
          const events = receive(
            connected,
            params.turnRunId,
            signal,
            async (event) => {
              await sink(event);
              delivered++;
            },
            () => settled,
            retryDelayMs,
          ).catch(async (error: unknown) => {
            if (failure === undefined && isRunNotFound(error)) {
              const outcome = await withinGrace(answered, lostAnswerGraceMs);
              if (
                outcome?.status === 'failed' &&
                outcome.turnRunId === params.turnRunId &&
                outcome.eventCount === delivered
              ) {
                lost = outcome;
                return delivered;
              }
            }
            return fail(error);
          });
          try {
            const [result, count] = await Promise.allSettled([
              instruction,
              events,
            ]);
            if (failure) throw failure.error;
            if (lost) return lost;
            if (
              result.status !== 'fulfilled' ||
              count.status !== 'fulfilled' ||
              result.value.turnRunId !== params.turnRunId ||
              result.value.eventCount !== count.value
            )
              throw canopyCapabilityUnavailableError();
            return result.value;
          } finally {
            lifetime.abort();
          }
        });
      } finally {
        forwarded.delete(params.turnRunId);
      }
    },
    steer: (params, context) =>
      forward((connected) =>
        connected.instruction('worker.agent.turn.steer', params, {
          metadata: { ...context.metadata, idempotencyKey: params.attemptId },
          signal: context.signal,
          markDispatched: context.markDispatched,
        }),
      ),
    control: (params, context) =>
      forward((connected) =>
        connected.instruction('worker.agent.turn.control', params, {
          metadata: context.metadata,
          signal: context.signal,
          markDispatched: context.markDispatched,
        }),
      ),
  };
}
