import { randomUUID } from 'node:crypto';
import {
  isWorkerAgentHostWithdrawal,
  WORKER_AGENT_HOST_REQUESTS_PENDING_MAX,
  type WORKER_AGENT_HOST_REQUEST_INSTRUCTION_DEFINITIONS,
  type WORKER_AGENT_HOST_REQUEST_STREAM_DEFINITIONS,
  type WorkerAgentHelperRouteUnavailableReason,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostRequest,
  type WorkerAgentHostRequestRespondResult,
  type WorkerAgentHostRequestsItem,
  type WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';

import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
  canopyInvalidArgumentError,
} from '../../../runtime/errors';
import type {
  CanopyDispatcherInstructionHandlerMap,
  CanopyDispatcherStreamHandlerMap,
} from '../../../runtime/types';

/*
 * The agent worker's owner channel (CAN-9909): requests the worker raises
 * for its owner (Electron main) to settle, served over
 * `worker.agent.hostRequests` to one owner subscription at a time and
 * settled with `worker.agent.hostRequest.respond`. It follows the pipeline
 * owner channel (CAN-5771): a new subscription replaces the old and receives
 * every pending request, and a withdrawn request is announced so the owner
 * stops working on it.
 */

/** How long a request waits for an owner to subscribe. */
export const AGENT_HOST_OWNER_WAIT_MS = 10_000;
/** How long the owner has to settle one request. */
export const AGENT_HOST_REQUEST_DEADLINE_MS = 60_000;
/** Settled request ids kept to answer a late or repeated respond. */
const SETTLED_MEMORY = 512;

const LEGACY_OWNER_ROUTE_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    'This version of the desktop app cannot give background helpers a route. Update the app.',
};

/** The answer each request kind takes, besides the owner's refusal. */
const ANSWER_FOR: Readonly<
  Record<
    WorkerAgentHostActionRequest['kind'],
    Exclude<WorkerAgentHostResult['status'], 'failure' | 'unavailable'>
  >
> = {
  'helper.policy.check': 'policy',
  'helper.route.resolve': 'route',
  'helper.route.release': 'released',
  'owner.app.isPackaged': 'packaged',
  'owner.wakeLock.acquire': 'wakeLock.acquired',
  'owner.wakeLock.release': 'wakeLock.released',
  'owner.model.routing': 'model.routing',
  'owner.model.invocation': 'model.invocation',
};

export function agentHostRequestNotFoundError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'worker.agent.hostRequestNotFound',
    message: 'This host request was not raised here.',
    retry: { kind: 'never' },
  });
}

/** No owner settles the agent worker's host requests. */
export function agentHostOwnerUnavailableError(): CanopyOperationError {
  return canopyCapabilityUnavailableError(
    'No desktop owner answers this agent worker.',
  );
}

/** The owner refused a request; its message is the owner's reason. */
export class AgentHostRequestRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentHostRequestRefusedError';
  }
}

/**
 * The owner keeps this helper route to itself: it runs on the owner's
 * loopback proxy env (CAN-9909 QR-4). A refusal, typed by its reason.
 */
export class AgentHostRouteUnavailableError extends AgentHostRequestRefusedError {
  readonly reason: WorkerAgentHelperRouteUnavailableReason;
  constructor(reason: WorkerAgentHelperRouteUnavailableReason) {
    super(
      "This helper route runs on the desktop app's proxy, so it is not available to the background service.",
    );
    this.name = 'AgentHostRouteUnavailableError';
    this.reason = reason;
  }
}

type Subscriber = (item: WorkerAgentHostRequestsItem) => void;

interface Pending {
  readonly request: WorkerAgentHostRequest;
  readonly settle: (result: WorkerAgentHostResult) => void;
}

export interface AgentHostRequestHandlers {
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof WORKER_AGENT_HOST_REQUEST_INSTRUCTION_DEFINITIONS
  >;
  streams: CanopyDispatcherStreamHandlerMap<
    typeof WORKER_AGENT_HOST_REQUEST_STREAM_DEFINITIONS
  >;
}

export interface AgentHostRequestBrokerOptions {
  /** Defaults to {@link AGENT_HOST_OWNER_WAIT_MS}. */
  ownerWaitMs?: number;
  /** Defaults to {@link AGENT_HOST_REQUEST_DEADLINE_MS}. */
  deadlineMs?: number;
}

export class AgentHostRequestBroker {
  private readonly pending = new Map<string, Pending>();
  private readonly settled = new Map<string, string>();
  private subscriber: Subscriber | null = null;
  private endCurrent: (() => void) | null = null;
  private readonly ownerWaiters = new Set<() => void>();
  private readonly ownerSubscribedListeners = new Set<() => void>();
  private closed = false;
  private readonly ownerWaitMs: number;
  private readonly deadlineMs: number;

  constructor(options: AgentHostRequestBrokerOptions = {}) {
    this.ownerWaitMs = options.ownerWaitMs ?? AGENT_HOST_OWNER_WAIT_MS;
    this.deadlineMs = options.deadlineMs ?? AGENT_HOST_REQUEST_DEADLINE_MS;
  }

  /** Whether an owner subscription is open now. */
  ownerSubscribed(): boolean {
    return this.subscriber !== null;
  }

  /**
   * Notifies `listener` whenever an owner subscribes (including reconnects),
   * after pending requests have been replayed. Returns an unsubscribe handle.
   */
  onOwnerSubscribed(listener: () => void): () => void {
    this.ownerSubscribedListeners.add(listener);
    return () => {
      this.ownerSubscribedListeners.delete(listener);
    };
  }

  /**
   * Raise a request and resolve with the owner's result. Waits briefly for
   * an owner to subscribe, then fails as unavailable. Aborting `signal`, or
   * the deadline passing, withdraws the request.
   */
  async raise(
    request: WorkerAgentHostActionRequest,
    signal: AbortSignal,
  ): Promise<WorkerAgentHostResult> {
    signal.throwIfAborted();
    if (this.closed) throw agentHostOwnerUnavailableError();
    await this.waitForOwner(signal);
    if (this.closed) throw agentHostOwnerUnavailableError();
    if (this.pending.size >= WORKER_AGENT_HOST_REQUESTS_PENDING_MAX)
      throw canopyCapabilityUnavailableError(
        'Too many agent host requests are waiting for the desktop owner.',
      );
    const deadline = AbortSignal.timeout(this.deadlineMs);
    const withdrawOn = AbortSignal.any([signal, deadline]);
    const raised: WorkerAgentHostRequest = {
      requestId: randomUUID(),
      deadlineAt: new Date(Date.now() + this.deadlineMs).toISOString(),
      request,
    };
    return new Promise<WorkerAgentHostResult>((resolve, reject) => {
      const withdrawnError = (): Error => {
        const reason: unknown = withdrawOn.reason;
        return reason instanceof Error
          ? reason
          : new Error('The agent host request was withdrawn.');
      };
      const withdraw = (): void => {
        if (this.pending.get(raised.requestId)?.request !== raised) return;
        this.pending.delete(raised.requestId);
        this.remember(raised.requestId);
        this.subscriber?.({ withdrawn: true, requestId: raised.requestId });
        reject(withdrawnError());
      };
      // Aborted before it was ever pending: nothing to withdraw or announce.
      if (withdrawOn.aborted) {
        reject(withdrawnError());
        return;
      }
      withdrawOn.addEventListener('abort', withdraw, { once: true });
      this.pending.set(raised.requestId, {
        request: raised,
        settle: (result) => {
          withdrawOn.removeEventListener('abort', withdraw);
          resolve(result);
        },
      });
      this.subscriber?.(raised);
    });
  }

  /** Settle a pending request exactly once. */
  respond(
    requestId: string,
    result: WorkerAgentHostResult,
  ): WorkerAgentHostRequestRespondResult {
    const pending = this.pending.get(requestId);
    if (pending) {
      const kind = pending.request.request.kind;
      if (
        result.status !== 'failure' &&
        result.status !== ANSWER_FOR[kind] &&
        // A route the owner keeps to itself (CAN-9909 QR-4).
        !(result.status === 'unavailable' && kind === 'helper.route.resolve')
      ) {
        // The request fails at once rather than waiting out its deadline.
        this.pending.delete(requestId);
        this.remember(requestId);
        pending.settle({
          status: 'failure',
          message: 'The desktop owner answered with the wrong kind of result.',
        });
        throw canopyInvalidArgumentError(
          'This answer does not fit the host request it settles.',
        );
      }
      this.pending.delete(requestId);
      const settledAt = this.remember(requestId);
      pending.settle(result);
      return { requestId, outcome: 'applied', settledAt };
    }
    const settledAt = this.settled.get(requestId);
    if (settledAt !== undefined)
      return { requestId, outcome: 'already_settled', settledAt };
    throw agentHostRequestNotFoundError();
  }

  /**
   * Make `subscriber` the owner: it replaces (and ends) the previous one,
   * then receives every pending request and each new item.
   */
  subscribe(subscriber: Subscriber, end: () => void): () => void {
    const previousEnd = this.endCurrent;
    this.subscriber = subscriber;
    this.endCurrent = end;
    previousEnd?.();
    for (const { request } of Array.from(this.pending.values()))
      subscriber(request);
    for (const wake of Array.from(this.ownerWaiters)) wake();
    for (const listener of Array.from(this.ownerSubscribedListeners))
      listener();
    return () => {
      if (this.subscriber !== subscriber) return;
      this.subscriber = null;
      this.endCurrent = null;
    };
  }

  /**
   * Fails every pending request and ends the owner subscription; later
   * requests fail as unavailable at once.
   */
  close(): void {
    this.closed = true;
    for (const [requestId, pending] of Array.from(this.pending)) {
      this.pending.delete(requestId);
      this.remember(requestId);
      pending.settle({
        status: 'failure',
        message: 'The agent worker is shutting down.',
      });
    }
    const end = this.endCurrent;
    this.subscriber = null;
    this.endCurrent = null;
    end?.();
    for (const wake of Array.from(this.ownerWaiters)) wake();
    this.ownerSubscribedListeners.clear();
  }

  handlers(): AgentHostRequestHandlers {
    return {
      instructions: {
        'worker.agent.hostRequest.respond': ({ requestId, result }) => {
          try {
            return Promise.resolve(this.respond(requestId, result));
          } catch (error) {
            return Promise.reject(
              error instanceof Error ? error : new Error(String(error)),
            );
          }
        },
      },
      streams: {
        'worker.agent.hostRequests': (params, _context, sink) => {
          let stop: (() => void) | null = null;
          let stopped = false;
          const release = (): void => {
            stopped = true;
            stop?.();
          };
          // An owner that did not promise proxy-free routes (an older
          // desktop) never sees a route lookup, so it never sends proxy env
          // (CAN-9909 QR-4). The lookup fails here instead.
          const proxyFree = params.proxyFreeHelperRoutes === true;
          stop = this.subscribe(
            (item) => {
              if (
                !proxyFree &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'helper.route.resolve'
              ) {
                this.respond(item.requestId, LEGACY_OWNER_ROUTE_REFUSAL);
                return;
              }
              if (sink.emit(item) === null) release();
            },
            () => {
              release();
              sink.end('completed');
            },
          );
          if (stopped) stop();
          return Promise.resolve(release);
        },
      },
    };
  }

  private waitForOwner(signal: AbortSignal): Promise<void> {
    if (this.subscriber) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', aborted);
        this.ownerWaiters.delete(wake);
      };
      const wake = (): void => {
        done();
        resolve();
      };
      const aborted = (): void => {
        done();
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new Error('The agent host request was withdrawn.'),
        );
      };
      const timer = setTimeout(() => {
        done();
        reject(agentHostOwnerUnavailableError());
      }, this.ownerWaitMs);
      timer.unref?.();
      this.ownerWaiters.add(wake);
      signal.addEventListener('abort', aborted, { once: true });
    });
  }

  private remember(requestId: string): string {
    const settledAt = new Date().toISOString();
    this.settled.delete(requestId);
    this.settled.set(requestId, settledAt);
    for (const key of Array.from(this.settled.keys())) {
      if (this.settled.size <= SETTLED_MEMORY) break;
      this.settled.delete(key);
    }
    return settledAt;
  }
}
