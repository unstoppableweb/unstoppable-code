import type {
  AgentRunnerAdapter,
  AgentRunRequest,
  DelegatedEventSink,
  NativeRunHandle,
} from '@canopy/desktop-shared/node/delegation';
import type { CoreSubagentRunResult } from '@canopy/core-runtime/node/agent/turns';
import type { AgentDelegationEvent } from '@canopy/protocol/delegation';
import type { ChatInputAdmission } from '@canopy/protocol/remote-control/shell/input-delivery';
import { routesSubagentToDaemon } from '../canopy-runtime/daemon-subagent-run-route';
import {
  beginStagedSubagentRun,
  beginSubagentRun,
  type StagedSubagentRunHandle,
  type SubagentRunHandle,
} from './subagent-runs';
import { logMainProcessWarn } from '../lib/main-process-logging';

interface StagedRun {
  readonly kind: 'staged';
  readonly handle: StagedSubagentRunHandle;
  /** Whether the runner confirmed a stop; pending while one is in flight. */
  stopped: Promise<boolean> | boolean;
  /** The runner's terminal event status, once it emitted one. */
  readonly terminal: { status?: string };
}

interface DaemonRun {
  readonly kind: 'daemon';
  readonly handle: SubagentRunHandle;
}

function closedOutcome(
  stopped: boolean,
  terminalStatus: string | undefined,
): 'completed' | 'failed' | 'cancelled' {
  if (stopped || terminalStatus === 'cancelled') return 'cancelled';
  return terminalStatus === 'failed' || terminalStatus === 'deadline_exceeded'
    ? 'failed'
    : 'completed';
}

type DelegatedEvent = AgentDelegationEvent['event'];

/**
 * The parent's view of a daemon child once its result is in: started, its
 * answer, then its terminal. The broker only records a transcript (and its
 * truncation) for a running generation, and only `started` makes it
 * running. This is not a start synthesized on a transport ack: the daemon
 * admitted and ran the child, and this relays what it reported.
 */
export function daemonChildEvents(
  subagentRunId: string,
  result: CoreSubagentRunResult,
): DelegatedEvent[] {
  const output = result.status === 'cancelled' ? undefined : result.output;
  const now = Date.now();
  const events: DelegatedEvent[] = [{ type: 'started' }];
  if (output?.items.length)
    events.push({
      type: 'transcript',
      items: output.items.map((item, index) => ({
        id: `${subagentRunId}:${index}`,
        sequence: index + 1,
        occurredAt: now,
        type: item.type,
        text: item.text,
      })),
      ...(output.truncated && { truncated: true }),
    });
  const finalText = output?.finalText ? { finalText: output.finalText } : {};
  events.push(
    result.status === 'failed'
      ? {
          type: 'terminal',
          status: 'failed',
          ...finalText,
          error: {
            code: 'runtime_error',
            message: result.error.message,
            retryable: false,
          },
        }
      : { type: 'terminal', status: result.status, ...finalText },
  );
  return events;
}

/**
 * Wraps one registered runner (D13). Each generation is routed before it
 * starts: a child the daemon serves (routesSubagentToDaemon) runs there and
 * this runner never starts it; any other runs on this runner as it always
 * did, staged on the in-process worker. Never both, and never one after the
 * other's refusal.
 */
export function withSubagentWorkerRuns(
  adapter: AgentRunnerAdapter,
  deps: {
    begin?: typeof beginSubagentRun;
    beginStaged?: typeof beginStagedSubagentRun;
    routesToDaemon?: (request: AgentRunRequest) => boolean;
  } = {},
): AgentRunnerAdapter {
  const begin = deps.begin ?? beginSubagentRun;
  const beginStaged = deps.beginStaged ?? beginStagedSubagentRun;
  const routesToDaemon = deps.routesToDaemon ?? routesSubagentToDaemon;
  const started = new Map<string, StagedRun | DaemonRun>();

  const startOnDaemon = async (
    request: AgentRunRequest,
    sink: DelegatedEventSink,
  ): Promise<NativeRunHandle> => {
    const handle = await begin(request);
    const runId = handle.subagentRunId;
    started.set(runId, { kind: 'daemon', handle });
    // The daemon owns provider events. Only its result moves this broker
    // generation (started, answer, terminal); never a transport ack.
    void handle.settled
      .then(async (result) => {
        let sequence = 0;
        for (const event of daemonChildEvents(runId, result))
          await sink({
            delegationId: request.delegationId,
            runGeneration: request.runGeneration,
            sequence: ++sequence,
            occurredAt: Date.now(),
            event,
          });
      })
      .catch(() =>
        logMainProcessWarn('[subagent-runs] Terminal delivery failed.'),
      );
    return { runId };
  };

  const startStaged = async (
    request: AgentRunRequest,
    sink: DelegatedEventSink,
  ): Promise<NativeRunHandle> => {
    const { parent } = request;
    const handle = await beginStaged({
      delegationId: request.delegationId,
      runGeneration: request.runGeneration,
      harnessId: adapter.harnessId,
      scope: {
        workspaceId: parent.projectId,
        worktreeId: parent.worktreeId,
        chatId: parent.chatId,
      },
      parentTurnId:
        parent.parentDelegationId === undefined
          ? parent.userMessageId
          : undefined,
      parentDelegation:
        parent.parentDelegationId !== undefined &&
        parent.parentRunGeneration !== undefined
          ? {
              delegationId: parent.parentDelegationId,
              runGeneration: parent.parentRunGeneration,
            }
          : undefined,
    });
    const terminal: StagedRun['terminal'] = {};
    const observed: DelegatedEventSink = (event) => {
      if (event.event.type === 'terminal') terminal.status = event.event.status;
      return sink(event);
    };
    let native: NativeRunHandle;
    try {
      native = await handle.execute(() => adapter.start(request, observed));
    } catch (error) {
      handle.settle('failed');
      throw error;
    }
    started.set(native.runId, {
      kind: 'staged',
      handle,
      stopped: false,
      terminal,
    });
    return native;
  };

  const wrapped: AgentRunnerAdapter = {
    harnessId: adapter.harnessId,
    runtimeKind: adapter.runtimeKind,
    adapterVersion: adapter.adapterVersion,
    canRun: (route) => adapter.canRun(route),
    start: (request, sink) =>
      routesToDaemon(request)
        ? startOnDaemon(request, sink)
        : startStaged(request, sink),
    stop: async (native, reason) => {
      const run = started.get(native.runId);
      if (run?.kind === 'daemon') {
        if (await run.handle.stop()) return { stopped: true };
        return {
          stopped: false,
          error: {
            code: 'launch_uncertain',
            message: 'The background service did not confirm the stop.',
            retryable: false,
          },
        };
      }
      // Deferred so the pending stop is recorded before the runner can close.
      const receipt = Promise.resolve().then(() =>
        adapter.stop(native, reason),
      );
      if (run) {
        const previous = run.stopped;
        run.stopped = receipt.then(
          async ({ stopped }) => stopped || (await previous),
          () => previous,
        );
      }
      return receipt;
    },
    close: async (native): Promise<void> => {
      const run = started.get(native.runId);
      started.delete(native.runId);
      if (run?.kind === 'daemon') return;
      if (!run) return adapter.close(native);
      try {
        await run.handle.execute(() => adapter.close(native));
      } catch (error) {
        run.handle.settle('failed');
        throw error;
      }
      // Cleanup can close the run while a stop is pending (its terminal
      // arrived first): settle by the stop's receipt without waiting on it
      // here, since a runner's stop may itself wait for cleanup.
      void Promise.resolve(run.stopped).then((stopped) =>
        run.handle.settle(closedOutcome(stopped, run.terminal.status)),
      );
    },
  };
  const steer = adapter.steer?.bind(adapter);
  // A runner without steering stays without it; a daemon child of one with
  // steering is refused typed, never silently dropped.
  if (steer)
    wrapped.steer = (native, request): Promise<ChatInputAdmission> =>
      started.get(native.runId)?.kind === 'daemon'
        ? Promise.resolve({
            kind: 'rejected',
            attemptId: request.attemptId,
            reason:
              'This delegate runs in the background service, which does not take steering yet.',
          })
        : steer(native, request);
  return wrapped;
}
