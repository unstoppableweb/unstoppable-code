import { randomUUID } from 'node:crypto';
import {
  LEDGER_HOST_PAYLOAD_MAX_BYTES,
  type LEDGER_HOST_INSTRUCTION_DEFINITIONS,
  type LEDGER_HOST_STREAM_DEFINITIONS,
  type LedgerContainer,
  type LedgerHostPort,
  type LedgerHostRequest,
  type LedgerHostResponse,
} from '@canopy/protocol/canopy-core';
import type {
  CanopyDispatcherInstructionHandlerMap,
  CanopyDispatcherStreamHandlerMap,
} from '../../runtime/types';
import {
  sameContainer,
  type LedgerPausedPipelineAgent,
  type LedgerPipelineAgentSource,
} from './pipeline-agent-owners';

/*
 * The daemon side of the Agent Ledger host channel (CAN-9905 LG-3a, Ruling
 * 16:18 UK Dec 14). The daemon's Ledger asks Electron main for what only main
 * holds over `core.ledger.hostRequests`, one owner subscription at a time (a
 * new one replaces the old and receives every pending request again), and
 * main settles each with `core.ledger.hostRequest.respond`. A request waits
 * at most `LEDGER_HOST_WAIT_MS` for an owner and as long again for its
 * answer, then fails; the Ledger treats a failed read as it treated a failed
 * read in main. Only IDs, timestamps, counts and display names cross.
 */

/** How long a request waits for an owner, and then for its answer. */
export const LEDGER_HOST_WAIT_MS = 10_000;

export class LedgerHostRequestFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerHostRequestFailedError';
  }
}

type Sink = (request: LedgerHostRequest) => void;

export interface LedgerHostChannel {
  /** Main's answer to one read-back, JSON-decoded; rejects when it fails. */
  request(port: LedgerHostPort, args: unknown): Promise<unknown>;
  readonly handlers: {
    instructions: Pick<
      CanopyDispatcherInstructionHandlerMap<
        typeof LEDGER_HOST_INSTRUCTION_DEFINITIONS
      >,
      'core.ledger.hostRequest.respond'
    >;
    streams: Pick<
      CanopyDispatcherStreamHandlerMap<typeof LEDGER_HOST_STREAM_DEFINITIONS>,
      'core.ledger.hostRequests'
    >;
  };
  close(): void;
}

export function createLedgerHostChannel(
  options: { readonly waitMs?: number } = {},
): LedgerHostChannel {
  const waitMs = options.waitMs ?? LEDGER_HOST_WAIT_MS;
  const pending = new Map<
    string,
    { request: LedgerHostRequest; settle: (r: LedgerHostResponse) => void }
  >();
  const ownerWaiters = new Set<() => void>();
  let sink: Sink | null = null;
  let endCurrent: (() => void) | null = null;
  let closed = false;

  const waitForOwner = (): Promise<boolean> =>
    sink !== null
      ? Promise.resolve(true)
      : new Promise((resolve) => {
          const wake = (): void => {
            clearTimeout(timer);
            ownerWaiters.delete(wake);
            resolve(sink !== null);
          };
          const timer = setTimeout(wake, waitMs);
          timer.unref?.();
          ownerWaiters.add(wake);
        });

  async function request(
    port: LedgerHostPort,
    args: unknown,
  ): Promise<unknown> {
    const argsJson = JSON.stringify(args ?? null);
    if (closed || argsJson.length > LEDGER_HOST_PAYLOAD_MAX_BYTES)
      throw new LedgerHostRequestFailedError('The Ledger host is unavailable.');
    if (!(await waitForOwner()) || closed)
      throw new LedgerHostRequestFailedError(
        'No desktop owner answers the Ledger.',
      );
    const raised: LedgerHostRequest = {
      requestId: randomUUID(),
      port,
      argsJson,
    };
    const response = await new Promise<LedgerHostResponse>((resolve) => {
      const timer = setTimeout(() => {
        if (!pending.delete(raised.requestId)) return;
        resolve({ ok: false, reason: 'failed' });
      }, waitMs);
      timer.unref?.();
      pending.set(raised.requestId, {
        request: raised,
        settle: (answer): void => {
          clearTimeout(timer);
          resolve(answer);
        },
      });
      sink?.(raised);
    });
    if (!response.ok)
      throw new LedgerHostRequestFailedError('The Ledger host read failed.');
    return JSON.parse(response.valueJson) as unknown;
  }

  function settleAll(): void {
    for (const [requestId, entry] of Array.from(pending)) {
      pending.delete(requestId);
      entry.settle({ ok: false, reason: 'failed' });
    }
  }

  return {
    request,
    handlers: {
      instructions: {
        'core.ledger.hostRequest.respond': ({ requestId, response }) => {
          const entry = pending.get(requestId);
          if (entry !== undefined) {
            pending.delete(requestId);
            entry.settle(response);
            return Promise.resolve({ outcome: 'applied' as const });
          }
          // Unknown or already settled: either way nothing is pending.
          return Promise.resolve({ outcome: 'already_settled' as const });
        },
      },
      streams: {
        'core.ledger.hostRequests': (_params, _context, streamSink) => {
          let stopped = false;
          const mine: Sink = (item): void => {
            if (streamSink.emit(item) === null) release();
          };
          const release = (): void => {
            stopped = true;
            if (sink !== mine) return;
            sink = null;
            endCurrent = null;
          };
          const previousEnd = endCurrent;
          sink = mine;
          endCurrent = (): void => {
            release();
            streamSink.end('completed');
          };
          previousEnd?.();
          for (const { request: item } of Array.from(pending.values()))
            if (!stopped) mine(item);
          for (const wake of Array.from(ownerWaiters)) wake();
          return Promise.resolve(release);
        },
      },
    },
    close(): void {
      closed = true;
      settleAll();
      const end = endCurrent;
      sink = null;
      endCurrent = null;
      end?.();
      for (const wake of Array.from(ownerWaiters)) wake();
    },
  };
}

/**
 * Main's paused pipeline agents, mirrored synchronously in the daemon (gap
 * fix 1). Main sends the whole record on every change and on each (re)attach;
 * a replace with a generation not above the last is dropped. Until the first
 * replace after a daemon start the mirror is empty, which offers no paused
 * agent, as main does before its pipeline host records one.
 *
 * `withAdmission` serializes the daemon's owner commits per execution. Main's
 * own admission fence is not held across the process boundary yet: the
 * two-phase lease that does that is LG-3b's gap fix 2.
 */
export class LedgerPipelineAgentMirror implements LedgerPipelineAgentSource {
  private agents: readonly LedgerPausedPipelineAgent[] = [];
  private generation = -1;
  private readonly fences = new Map<string, Promise<unknown>>();

  replace(
    generation: number,
    agents: readonly LedgerPausedPipelineAgent[],
  ): boolean {
    if (generation <= this.generation) return false;
    this.generation = generation;
    this.agents = agents;
    return true;
  }

  list(
    container: LedgerContainer,
    containerCreatedAt?: string,
  ): readonly LedgerPausedPipelineAgent[] {
    return this.agents.filter(
      (agent) =>
        sameContainer(agent.container, container) &&
        // Another account's global Ledger shares its owner, not its agents.
        (container.kind !== 'global' ||
          agent.containerCreatedAt === undefined ||
          agent.containerCreatedAt === containerCreatedAt),
    );
  }

  find(agentSessionId: string): LedgerPausedPipelineAgent | undefined {
    return this.agents.find((agent) => agent.agentSessionId === agentSessionId);
  }

  withAdmission<T>(executionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.fences.get(executionId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.fences.set(executionId, tail);
    void tail.then(() => {
      if (this.fences.get(executionId) === tail)
        this.fences.delete(executionId);
    });
    return run;
  }
}
