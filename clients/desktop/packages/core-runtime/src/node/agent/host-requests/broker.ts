import { randomUUID } from 'node:crypto';
import {
  isWorkerAgentHostWithdrawal,
  WORKER_AGENT_HOST_REQUESTS_PENDING_MAX,
  WorkerAgentHostResultSchema,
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
import type {
  AgentHostAnswerStatusByKind,
  AgentHostSelfCustodyHandlers,
} from './self-custody-handlers';

/*
 * The agent worker's owner channel (CAN-9909): requests the worker raises
 * for its owner (Electron main) to settle, served over
 * `worker.agent.hostRequests` to one owner subscription at a time and
 * settled with `worker.agent.hostRequest.respond`. It follows the pipeline
 * owner channel (CAN-5771): a new subscription replaces the old and receives
 * every pending request, and a withdrawn request is announced so the owner
 * stops working on it.
 *
 * In `daemon` custody (CAN-10760) there is no owner: the handlers the broker
 * was built with settle each request in process, and nobody may subscribe.
 * Without handlers the broker never settles a request itself.
 */

/** How long a request waits for an owner to subscribe. */
export const AGENT_HOST_OWNER_WAIT_MS = 10_000;
/** How long the owner has to settle one request. */
export const AGENT_HOST_REQUEST_DEADLINE_MS = 60_000;
/**
 * The longest a request may ask to wait: a Claude terminal's approval card,
 * which waits for the person as long as the CLI's approval hook does
 * (CAN-9905).
 */
export const AGENT_HOST_REQUEST_DEADLINE_MAX_MS = 600_000;
/** Settled request ids kept to answer a late or repeated respond. */
const SETTLED_MEMORY = 512;

const LEGACY_OWNER_ROUTE_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    'This version of the desktop app cannot give background helpers a route. Update the app.',
};

const LEGACY_OWNER_APPROVAL_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    'This version of the desktop app cannot check tool calls for background Claude workers. Update the app.',
};

const LEGACY_OWNER_TURN_CREDENTIAL_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    'This version of the desktop app cannot vouch for background chat turns. Update the app.',
};

const LEGACY_OWNER_MODEL_DEFAULT_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    'This version of the desktop app cannot choose a model for background chat turns. Update the app.',
};

const TURN_CREDENTIAL_KINDS: ReadonlySet<WorkerAgentHostActionRequest['kind']> =
  new Set(['owner.turnCredential.attest', 'owner.turnCredential.release']);

const LEGACY_OWNER_TERMINAL_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    'This version of the desktop app cannot answer Claude terminals run by the background service. Update the app.',
};

/** The daemon-owned Claude terminal session kinds (CAN-9905, revision 6). */
const CLAUDE_TERMINAL_KINDS: ReadonlySet<WorkerAgentHostActionRequest['kind']> =
  new Set([
    'claudeTerminal.launch.credentials',
    'claudeTerminal.approval.card',
    'claudeTerminal.codeGraph.context',
    'claudeTerminal.prompt.facts',
    'claudeTerminal.botMode.check',
    'claudeTerminal.hook.observed',
  ]);

const CLAUDE_WORKER_APPROVAL_KINDS: ReadonlySet<
  WorkerAgentHostActionRequest['kind']
> = new Set([
  'claudeWorker.approval.open',
  'claudeWorker.approval.check',
  'claudeWorker.approval.close',
]);

const selfCustodyRefusal = (message: string): WorkerAgentHostResult => ({
  status: 'failure',
  message,
});

/** The answer each request kind takes, besides the owner's refusal. */
const ANSWER_FOR: Readonly<AgentHostAnswerStatusByKind> = {
  'helper.policy.check': 'policy',
  'helper.route.resolve': 'route',
  'helper.route.release': 'released',
  'helper.route.waitForQuota': 'quota.ready',
  'owner.app.isPackaged': 'packaged',
  'owner.wakeLock.acquire': 'wakeLock.acquired',
  'owner.wakeLock.release': 'wakeLock.released',
  'owner.model.routing': 'model.routing',
  'owner.model.invocation': 'model.invocation',
  'claudeWorker.approval.open': 'claudeWorker.approval.opened',
  'claudeWorker.approval.check': 'claudeWorker.approval.decision',
  'claudeWorker.approval.close': 'claudeWorker.approval.closed',
  'owner.turnCredential.attest': 'turnCredential.attested',
  'owner.turnCredential.release': 'turnCredential.released',
  'owner.model.default': 'model.default',
  'claudeTerminal.launch.credentials': 'claudeTerminal.launch.credentials',
  'claudeTerminal.approval.card': 'claudeTerminal.approval.answer',
  'claudeTerminal.codeGraph.context': 'claudeTerminal.codeGraph.facts',
  'claudeTerminal.prompt.facts': 'claudeTerminal.prompt.facts',
  'claudeTerminal.botMode.check': 'claudeTerminal.botMode.verdict',
  'claudeTerminal.hook.observed': 'claudeTerminal.hook.projected',
};

/** Whether `result` is one its request kind takes, a refusal included. */
function answerFits(
  kind: WorkerAgentHostActionRequest['kind'],
  result: WorkerAgentHostResult,
): boolean {
  return (
    result.status === 'failure' ||
    result.status === ANSWER_FOR[kind] ||
    // A route the owner keeps to itself (CAN-9909 QR-4).
    (result.status === 'unavailable' && kind === 'helper.route.resolve')
  );
}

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

/** This daemon settles its own host requests, so nobody may own them. */
export function agentHostSelfCustodyError(): CanopyOperationError {
  return canopyCapabilityUnavailableError(
    'This daemon answers its own agent host requests and takes no owner.',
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

/** A `daemon` custody handler, with the kind it is keyed by erased. */
type SelfAnswer = (
  request: WorkerAgentHostActionRequest,
  signal: AbortSignal,
) => Promise<WorkerAgentHostResult>;

interface Pending {
  readonly request: WorkerAgentHostRequest;
  /** When the request expires on the monotonic clock (`performance.now()`). */
  readonly expiresAt: number;
  readonly settle: (result: WorkerAgentHostResult) => void;
  /** Withdraws the request as its deadline would. */
  readonly expire: () => void;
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
  /**
   * `daemon` custody (CAN-10760): these handlers settle every request, a kind
   * without one is refused, and no owner may subscribe. Absent is `desktop`
   * custody. Read once, so custody never changes while the broker lives.
   */
  selfCustody?: AgentHostSelfCustodyHandlers;
}

export class AgentHostRequestBroker {
  private readonly pending = new Map<string, Pending>();
  private readonly settled = new Map<string, string>();
  private subscriber: Subscriber | null = null;
  /** The current owner answers `claudeTerminal.*` (revision 6). */
  private subscriberAnswersClaudeTerminals = false;
  private endCurrent: (() => void) | null = null;
  private readonly ownerWaiters = new Set<() => void>();
  private readonly ownerSubscribedListeners = new Set<() => void>();
  private readonly ownerLostListeners = new Set<() => void>();
  private closed = false;
  private readonly ownerWaitMs: number;
  private readonly deadlineMs: number;
  /** The daemon's own answers, by kind; null in `desktop` custody. */
  private readonly selfCustody: ReadonlyMap<string, SelfAnswer> | null;
  /** Aborts the answers in progress when the broker closes. */
  private readonly lifetime = new AbortController();

  constructor(options: AgentHostRequestBrokerOptions = {}) {
    this.ownerWaitMs = options.ownerWaitMs ?? AGENT_HOST_OWNER_WAIT_MS;
    this.deadlineMs = options.deadlineMs ?? AGENT_HOST_REQUEST_DEADLINE_MS;
    this.selfCustody = options.selfCustody
      ? new Map(
          Object.entries(options.selfCustody).flatMap(([kind, handler]) =>
            // Each handler is keyed by the one kind it takes.
            handler ? [[kind, handler as SelfAnswer] as const] : [],
          ),
        )
      : null;
  }

  /** Whether an owner subscription is open now. */
  ownerSubscribed(): boolean {
    return this.subscriber !== null;
  }

  /**
   * Whether the owner subscribed now answers daemon-owned Claude terminal
   * sessions (CAN-9905). A session opens only while one does.
   */
  ownerAnswersClaudeTerminals(): boolean {
    return this.subscriber !== null && this.subscriberAnswersClaudeTerminals;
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
   * Notifies `listener` whenever the current owner subscription ends: it is
   * released, replaced by a new one (before the new one gets any request),
   * or the broker closes. Returns an unsubscribe handle.
   */
  onOwnerLost(listener: () => void): () => void {
    this.ownerLostListeners.add(listener);
    return () => {
      this.ownerLostListeners.delete(listener);
    };
  }

  private ownerLost(): void {
    for (const listener of Array.from(this.ownerLostListeners)) listener();
  }

  /**
   * Raise a request and resolve with the owner's result. Waits briefly for
   * an owner to subscribe, then fails as unavailable. Aborting `signal`, or
   * the deadline passing, withdraws the request. In `daemon` custody the
   * kind's handler settles it instead, and a kind without one is refused at
   * once.
   */
  async raise(
    request: WorkerAgentHostActionRequest,
    signal: AbortSignal,
    /**
     * A shorter deadline than the broker's for this request, once an owner
     * holds it; the request's `deadlineAt` says the same. With
     * `outlastsBroker`, a longer one is kept too, up to
     * {@link AGENT_HOST_REQUEST_DEADLINE_MAX_MS}: a card that waits for the
     * person.
     */
    options: { deadlineMs?: number; outlastsBroker?: true } = {},
  ): Promise<WorkerAgentHostResult> {
    signal.throwIfAborted();
    if (this.closed) throw agentHostOwnerUnavailableError();
    const selfAnswer = this.selfCustody?.get(request.kind);
    if (this.selfCustody && !selfAnswer)
      return selfCustodyRefusal(
        'This daemon does not support this agent host request.',
      );
    if (!this.selfCustody) await this.waitForOwner(signal);
    if (this.closed) throw agentHostOwnerUnavailableError();
    if (this.pending.size >= WORKER_AGENT_HOST_REQUESTS_PENDING_MAX)
      throw canopyCapabilityUnavailableError(
        'Too many agent host requests are waiting for the desktop owner.',
      );
    const deadlineMs = Math.min(
      options.deadlineMs ?? this.deadlineMs,
      options.outlastsBroker
        ? AGENT_HOST_REQUEST_DEADLINE_MAX_MS
        : this.deadlineMs,
    );
    const deadline = AbortSignal.timeout(deadlineMs);
    const withdrawOn = AbortSignal.any([signal, deadline]);
    const expiresAt = performance.now() + deadlineMs;
    const raised: WorkerAgentHostRequest = {
      requestId: randomUUID(),
      deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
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
        withdrawOn.removeEventListener('abort', withdraw);
        this.pending.delete(raised.requestId);
        this.remember(raised.requestId);
        this.subscriber?.({ withdrawn: true, requestId: raised.requestId });
        reject(
          withdrawOn.aborted
            ? withdrawnError()
            : new DOMException(
                'The agent host request passed its deadline.',
                'TimeoutError',
              ),
        );
      };
      // Aborted before it was ever pending: nothing to withdraw or announce.
      if (withdrawOn.aborted) {
        reject(withdrawnError());
        return;
      }
      withdrawOn.addEventListener('abort', withdraw, { once: true });
      this.pending.set(raised.requestId, {
        request: raised,
        expiresAt,
        expire: withdraw,
        settle: (result) => {
          withdrawOn.removeEventListener('abort', withdraw);
          resolve(result);
        },
      });
      if (selfAnswer) void this.answerSelf(raised, selfAnswer, withdrawOn);
      else this.subscriber?.(raised);
    });
  }

  /** `daemon` custody: settles one raised request with the daemon's answer. */
  private async answerSelf(
    { requestId, request }: WorkerAgentHostRequest,
    answer: SelfAnswer,
    withdrawn: AbortSignal,
  ): Promise<void> {
    let result: WorkerAgentHostResult;
    try {
      const answered = WorkerAgentHostResultSchema.safeParse(
        await answer(
          request,
          AbortSignal.any([withdrawn, this.lifetime.signal]),
        ),
      );
      result =
        answered.success && answerFits(request.kind, answered.data)
          ? answered.data
          : selfCustodyRefusal(
              'This daemon could not answer this agent host request.',
            );
    } catch {
      // The error's text is dropped: it may name a path or a credential.
      result = selfCustodyRefusal(
        'This daemon could not answer this agent host request.',
      );
    }
    // Withdrawn or closed meanwhile: a late answer applies to nothing.
    if (this.pending.has(requestId)) this.respond(requestId, result);
  }

  /** Settle a pending request exactly once. */
  respond(
    requestId: string,
    result: WorkerAgentHostResult,
  ): WorkerAgentHostRequestRespondResult {
    let pending = this.pending.get(requestId);
    // An answer after the deadline applies to nothing, even when the
    // deadline's timer has not run yet (a busy event loop).
    if (pending && performance.now() >= pending.expiresAt) {
      pending.expire();
      pending = undefined;
    }
    if (pending) {
      const kind = pending.request.request.kind;
      if (!answerFits(kind, result)) {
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
   * then receives every pending request and each new item. Refused in
   * `daemon` custody.
   */
  subscribe(
    subscriber: Subscriber,
    end: () => void,
    capabilities: { readonly claudeTerminals?: boolean } = {},
  ): () => void {
    if (this.selfCustody) throw agentHostSelfCustodyError();
    // Whatever was bound to the previous owner ends before the new one
    // sees a request.
    if (this.subscriber) this.ownerLost();
    const previousEnd = this.endCurrent;
    this.subscriber = subscriber;
    this.subscriberAnswersClaudeTerminals =
      capabilities.claudeTerminals === true;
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
      this.subscriberAnswersClaudeTerminals = false;
      this.endCurrent = null;
      this.ownerLost();
    };
  }

  /**
   * Fails every pending request and ends the owner subscription; later
   * requests fail as unavailable at once.
   */
  close(): void {
    this.closed = true;
    this.lifetime.abort();
    if (this.subscriber) this.ownerLost();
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
    this.subscriberAnswersClaudeTerminals = false;
    this.endCurrent = null;
    end?.();
    for (const wake of Array.from(this.ownerWaiters)) wake();
    this.ownerSubscribedListeners.clear();
    this.ownerLostListeners.clear();
  }

  handlers(): AgentHostRequestHandlers {
    return {
      instructions: {
        'worker.agent.hostRequest.respond': ({ requestId, result }) => {
          // Nothing raised here ever left the daemon in `daemon` custody.
          if (this.selfCustody)
            return Promise.reject(agentHostRequestNotFoundError());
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
          if (this.selfCustody)
            return Promise.reject(agentHostSelfCustodyError());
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
          // Likewise, an owner that did not promise Claude worker tool
          // approvals never sees one; the request fails here, and the
          // worker denies the tool call (CAN-9909 B2).
          const approvals = params.claudeWorkerToolApprovals === true;
          // And an owner that did not promise turn credential attestations
          // (revision 4) never sees one: the attestation fails, so the
          // launch refuses `native_auth` (CAN-6995 native_auth option A).
          const attestations = params.turnCredentialAttestations === true;
          // And one that did not promise model defaults (revision 5) never
          // sees `owner.model.default`: it fails, so a launch that names no
          // model is refused rather than run on a guess (CAN-6995 G2-b).
          const modelDefaults = params.modelDefaults === true;
          // And an owner that did not promise to answer daemon-owned Claude
          // terminals never sees their requests: the daemon fails closed
          // (no launch, a denied tool call, no hint) (CAN-9905).
          const terminals = params.claudeTerminalHooks === true;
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
              if (
                !approvals &&
                !isWorkerAgentHostWithdrawal(item) &&
                CLAUDE_WORKER_APPROVAL_KINDS.has(item.request.kind)
              ) {
                this.respond(item.requestId, LEGACY_OWNER_APPROVAL_REFUSAL);
                return;
              }
              if (
                !attestations &&
                !isWorkerAgentHostWithdrawal(item) &&
                TURN_CREDENTIAL_KINDS.has(item.request.kind)
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_TURN_CREDENTIAL_REFUSAL,
                );
                return;
              }
              if (
                !modelDefaults &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.model.default'
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_MODEL_DEFAULT_REFUSAL,
                );
                return;
              }
              if (
                !terminals &&
                !isWorkerAgentHostWithdrawal(item) &&
                CLAUDE_TERMINAL_KINDS.has(item.request.kind)
              ) {
                this.respond(item.requestId, LEGACY_OWNER_TERMINAL_REFUSAL);
                return;
              }
              if (sink.emit(item) === null) release();
            },
            () => {
              release();
              sink.end('completed');
            },
            { claudeTerminals: terminals },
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
