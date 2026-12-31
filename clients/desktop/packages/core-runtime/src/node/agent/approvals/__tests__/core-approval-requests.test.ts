import {
  CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS,
  CORE_APPROVAL_PENDING_QUERY_DEFINITIONS,
  type CanopySchemaOutput,
  type CoreApprovalPendingEventItem,
  type CoreApprovalPendingOpenResult,
  type CoreClientLeaseAcquireParamsSchema,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../../runtime/types';
import {
  createCanopyLeaseRegistry,
  type CanopyDaemonClock,
} from '../../../daemon/leases';
import {
  AgentHostRequestBroker,
  APPROVAL_UNAVAILABLE_MESSAGE,
  APPROVAL_UNAVAILABLE_REASON,
  createClaudeWorkerToolApprovalPort,
} from '../../host-requests';
import { ChatWaitLifecycle, type ChatWaitScope } from '../../waits';
import {
  APPROVAL_LEASE_ENDED_REASON,
  APPROVAL_PENDING_HELD_MAX,
  APPROVAL_PENDING_HELD_MAX_REASON,
  APPROVAL_PENDING_STOPPING_REASON,
  CoreApprovalRequests,
  cancelApprovalsOnLeaseEnd,
  leaseApprovalPort,
  leaseChatWaitPresence,
  type ApprovalAuthorityRevisions,
  type ApprovalClientPort,
  type ApprovalDeliveryPresence,
  type ApprovalRequestHandle,
  type ApprovalResponse,
  type ApprovalRevalidation,
  type ApprovalSettlement,
  type DeliveredApprovalRequest,
  type LeaseApprovalSink,
  type OpenApprovalRequest,
  createApprovalPendingHandlers,
  createDaemonApprovalPendingModule,
} from '..';
import {
  createApprovalRuleRevisions,
  createWorkspaceApprovalsManifestReader,
  resolveApprovalMode,
  type WorkspaceApprovalsManifestHost,
} from '../approvals-persistence';
import { registerApprovalsPersistenceWin32Suite } from './approvals-persistence-win32-suite';
import { registerClaudeWorkerSchemaConfigSuite } from './claude-worker-schema-config-suite';

const SCOPE: ChatWaitScope = {
  workspaceId: 'workspace-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};
const OWNER = 'session-1';
const ALLOW_ONCE = { behavior: 'allow', scope: 'once' } as const;
const DENY_ONCE = { behavior: 'deny', scope: 'once' } as const;

class DeliveryPresenceDouble implements ApprovalDeliveryPresence {
  private readonly attachWaiters = new Set<() => void>();
  private readonly detachWaiters = new Set<() => void>();
  private readonly failWaiters = new Set<(error: Error) => void>();
  throws = false;

  constructor(private isAttached: boolean) {}

  attached(): boolean {
    if (this.throws) throw new Error('presence failed');
    return this.isAttached;
  }

  whenAttached(signal: AbortSignal): Promise<void> {
    if (this.throws) return Promise.reject(new Error('presence failed'));
    return this.waitFor(this.isAttached, this.attachWaiters, signal);
  }

  whenDetached(signal: AbortSignal): Promise<void> {
    if (this.throws) return Promise.reject(new Error('presence failed'));
    return this.waitFor(!this.isAttached, this.detachWaiters, signal);
  }

  attach(): void {
    this.isAttached = true;
    for (const done of Array.from(this.attachWaiters)) done();
  }

  detach(): void {
    this.isAttached = false;
    for (const done of Array.from(this.detachWaiters)) done();
  }

  fail(): void {
    for (const reject of Array.from(this.failWaiters)) {
      reject(new Error('presence failed'));
    }
  }

  private waitFor(
    already: boolean,
    waiters: Set<() => void>,
    signal: AbortSignal,
  ): Promise<void> {
    if (already || signal.aborted) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        waiters.delete(done);
        this.failWaiters.delete(fail);
        signal.removeEventListener('abort', done);
      };
      const done = (): void => {
        cleanup();
        resolve();
      };
      const fail = (error: Error): void => {
        cleanup();
        reject(error);
      };
      waiters.add(done);
      this.failWaiters.add(fail);
      signal.addEventListener('abort', done, { once: true });
    });
  }
}

interface PortDouble extends ApprovalClientPort<string> {
  readonly presence: DeliveryPresenceDouble;
  readonly delivered: DeliveredApprovalRequest<string>[];
  readonly withdrawn: string[];
  currentResponder: unknown;
  throwOn: Set<'deliver' | 'withdraw' | 'accepts'>;
}

function portDouble(attached = true): PortDouble {
  const port: PortDouble = {
    presence: new DeliveryPresenceDouble(attached),
    delivered: [],
    withdrawn: [],
    currentResponder: 'A',
    throwOn: new Set(),
    deliver: (request): void => {
      if (port.throwOn.has('deliver')) throw new Error('deliver failed');
      port.delivered.push(request);
    },
    withdraw: (requestId): void => {
      if (port.throwOn.has('withdraw')) throw new Error('withdraw failed');
      port.withdrawn.push(requestId);
    },
    accepts: (responder): boolean => {
      if (port.throwOn.has('accepts')) throw new Error('accepts failed');
      return responder === port.currentResponder;
    },
  };
  return port;
}

interface RevisionDouble extends ApprovalAuthorityRevisions {
  advance(): void;
}

function revisionDouble(): RevisionDouble {
  let value = 1;
  const listeners = new Set<(revision: number) => void>();
  return {
    current: (): number => value,
    subscribe: (listener): (() => void) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    advance: (): void => {
      value += 1;
      void Promise.resolve().then(() => {
        for (const listener of Array.from(listeners)) listener(value);
      });
    },
  };
}

function attachedLifecycle(): ChatWaitLifecycle {
  return new ChatWaitLifecycle({
    presence: { attached: (): boolean => true },
  });
}

function setup(waits: ChatWaitLifecycle = attachedLifecycle()): {
  waits: ChatWaitLifecycle;
  revisions: RevisionDouble;
  broker: CoreApprovalRequests<string>;
  errors: string[];
} {
  const revisions = revisionDouble();
  const errors: string[] = [];
  let next = 0;
  const broker = new CoreApprovalRequests<string>({
    waits,
    revisions,
    newId: (): string => `req-${++next}`,
    onError: (_error, context): void => {
      errors.push(context);
    },
  });
  return { waits, revisions, broker, errors };
}

function openRequest(
  broker: CoreApprovalRequests<string>,
  port: PortDouble,
  overrides: Partial<OpenApprovalRequest<string>> = {},
): ApprovalRequestHandle {
  return broker.open({
    owner: OWNER,
    scope: SCOPE,
    presentation: (requestId): string => `card:${requestId}`,
    port,
    timeoutMs: null,
    revalidate: (): Promise<ApprovalRevalidation> => Promise.resolve('prompt'),
    ...overrides,
  });
}

function response(
  requestId: string,
  decision: ApprovalResponse['decision'],
  policyRevision: number | null,
  responder = 'A',
): ApprovalResponse {
  return {
    requestId,
    scope: SCOPE,
    responderId: responder,
    responder,
    policyRevision,
    decision,
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

describe('CoreApprovalRequests', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('an approval is one approval wait on the shared lifecycle', () => {
    const { waits, broker } = setup();
    const opened: unknown[] = [];
    waits.observe({
      opened: (wait): void => {
        opened.push(wait);
      },
      settled: (): void => undefined,
    });

    const handle = openRequest(broker, portDouble());

    expect(handle.requestId).toBe('req-1');
    expect(waits.isOpen('req-1')).toBe(true);
    expect(waits.hasOpenForSession(OWNER, 'approval')).toBe(true);
    expect(broker.hasPendingForOwner(OWNER)).toBe(true);
    expect(opened).toEqual([
      { waitId: 'req-1', kind: 'approval', scope: SCOPE, clientAttached: true },
    ]);
  });

  it('a request is owned by the broker, not by the client it was delivered to', async () => {
    const { waits, broker } = setup();
    const port = portDouble();
    const handle = openRequest(broker, port);
    expect(port.delivered).toHaveLength(1);

    port.presence.detach();
    await flush();
    port.currentResponder = 'B';
    port.presence.attach();
    await flush();

    expect(port.delivered).toHaveLength(2);
    expect(port.delivered[1]).toEqual({
      requestId: 'req-1',
      scope: SCOPE,
      policyRevision: 1,
      presentation: 'card:req-1',
    });
    expect(broker.respond(response('req-1', ALLOW_ONCE, 1, 'A'))).toEqual({
      status: 'refused',
      reason: 'not_eligible',
    });
    expect(broker.respond(response('req-1', ALLOW_ONCE, 1, 'B'))).toEqual({
      status: 'accepted',
    });
    await expect(handle.settled).resolves.toEqual({
      state: 'allowed',
      by: 'client',
      decision: ALLOW_ONCE,
    });
    expect(waits.isOpen('req-1')).toBe(false);
  });

  it('the first valid response wins and a late one gets conflict', async () => {
    const { broker } = setup();
    const port = portDouble();
    const handle = openRequest(broker, port);

    expect(broker.respond(response('req-1', ALLOW_ONCE, 1, 'A'))).toEqual({
      status: 'accepted',
    });
    expect(broker.respond(response('req-1', ALLOW_ONCE, 1, 'B'))).toEqual({
      status: 'refused',
      reason: 'already_settled',
    });
    await expect(handle.settled).resolves.toMatchObject({ state: 'allowed' });
  });

  it('a duplicate of the accepted response replays as accepted', async () => {
    const { broker } = setup();
    const port = portDouble();
    const handle = openRequest(broker, port);

    expect(broker.respond(response('req-1', ALLOW_ONCE, 1))).toEqual({
      status: 'accepted',
    });
    await handle.settled;
    await flush();

    expect(broker.respond(response('req-1', ALLOW_ONCE, 1))).toEqual({
      status: 'replayed',
    });
    expect(broker.respond(response('req-1', DENY_ONCE, 1))).toEqual({
      status: 'refused',
      reason: 'already_settled',
    });
  });

  it('a deny and stop after a plain deny is refused, since nothing stops the turn', async () => {
    const { broker } = setup();
    const port = portDouble();
    const denyAndStop = { ...DENY_ONCE, stopTurn: true };
    const denied = openRequest(broker, port);
    expect(broker.respond(response('req-1', DENY_ONCE, 1))).toEqual({
      status: 'accepted',
    });
    await denied.settled;
    expect(broker.respond(response('req-1', denyAndStop, 1))).toEqual({
      status: 'refused',
      reason: 'already_settled',
    });

    const stopped = openRequest(broker, port, { requestId: 'req-2' });
    expect(broker.respond(response('req-2', denyAndStop, 1))).toEqual({
      status: 'accepted',
    });
    await stopped.settled;
    for (const again of [denyAndStop, DENY_ONCE])
      expect(broker.respond(response('req-2', again, 1))).toEqual({
        status: 'replayed',
      });
  });

  it('an allow with a stale revision is refused and the request stays pending', () => {
    const { waits, revisions, broker } = setup();
    const port = portDouble();
    openRequest(broker, port);

    expect(broker.respond(response('req-1', ALLOW_ONCE, 0))).toEqual({
      status: 'refused',
      reason: 'stale_revision',
    });
    expect(waits.isOpen('req-1')).toBe(true);
    expect(port.delivered).toHaveLength(2);
    expect(port.delivered[1]?.policyRevision).toBe(1);

    revisions.advance();
    expect(broker.respond(response('req-1', ALLOW_ONCE, 1))).toEqual({
      status: 'refused',
      reason: 'stale_revision',
    });
    expect(waits.isOpen('req-1')).toBe(true);
  });

  it('a deny is accepted at any revision and before delivery', async () => {
    const { broker } = setup();
    const port = portDouble(false);
    const handle = openRequest(broker, port);
    expect(port.delivered).toHaveLength(0);

    expect(broker.respond(response('req-1', DENY_ONCE, null))).toEqual({
      status: 'accepted',
    });
    await expect(handle.settled).resolves.toEqual({
      state: 'denied',
      by: 'client',
      decision: DENY_ONCE,
    });
  });

  it('an allow after a failed delivery is refused not_delivered', async () => {
    const { broker, errors } = setup();
    const port = portDouble();
    port.throwOn.add('deliver');
    const handle = openRequest(broker, port);

    expect(errors).toEqual(['approval delivery']);
    expect(broker.pending()).toMatchObject([{ phase: 'waiting' }]);
    expect(broker.respond(response('req-1', ALLOW_ONCE, 1))).toEqual({
      status: 'refused',
      reason: 'not_delivered',
    });

    port.throwOn.delete('deliver');
    expect(broker.respond(response('req-1', ALLOW_ONCE, 1))).toEqual({
      status: 'refused',
      reason: 'not_delivered',
    });
    expect(port.delivered).toHaveLength(1);
    expect(broker.pending()).toMatchObject([{ phase: 'delivered' }]);
    expect(broker.respond(response('req-1', ALLOW_ONCE, 1))).toEqual({
      status: 'accepted',
    });
    await expect(handle.settled).resolves.toMatchObject({ state: 'allowed' });
  });

  it('a failed delivery to a returning client is not a delivery', async () => {
    const { waits, broker } = setup();
    const port = portDouble();
    openRequest(broker, port);

    port.presence.detach();
    await flush();
    port.throwOn.add('deliver');
    port.presence.attach();
    await flush();

    expect(broker.pending()).toMatchObject([{ phase: 'waiting' }]);
    expect(broker.respond(response('req-1', ALLOW_ONCE, 1))).toEqual({
      status: 'refused',
      reason: 'not_delivered',
    });
    expect(waits.isOpen('req-1')).toBe(true);
  });

  it('a presence failure stops counting the request as delivered', async () => {
    const { waits, broker, errors } = setup();
    const port = portDouble();
    openRequest(broker, port);
    expect(broker.pending()).toMatchObject([{ phase: 'delivered' }]);

    port.presence.fail();
    await flush();

    expect(errors).toEqual(['approval presence']);
    expect(broker.pending()).toMatchObject([{ phase: 'waiting' }]);
    expect(broker.respond(response('req-1', ALLOW_ONCE, 1))).toEqual({
      status: 'refused',
      reason: 'not_delivered',
    });
    expect(broker.respond(response('req-1', DENY_ONCE, 1))).toEqual({
      status: 'accepted',
    });
    expect(waits.isOpen('req-1')).toBe(false);
  });

  describe('a revision change revalidates the request', () => {
    it('a deny settles the request denied by policy and withdraws it', async () => {
      const { revisions, broker } = setup();
      const port = portDouble();
      const handle = openRequest(broker, port, {
        revalidate: (): Promise<ApprovalRevalidation> =>
          Promise.resolve('deny'),
      });

      revisions.advance();

      await expect(handle.settled).resolves.toEqual({
        state: 'denied',
        by: 'policy',
        reason: 'policy_denied',
      });
      await flush();
      expect(port.withdrawn).toEqual(['req-1']);
    });

    it('a prompt re-stamps the request and delivers it again', async () => {
      const { revisions, broker } = setup();
      const port = portDouble();
      const handle = openRequest(broker, port);

      revisions.advance();
      await flush();

      expect(port.delivered.map((d) => d.policyRevision)).toEqual([1, 2]);
      expect(broker.pending()).toMatchObject([
        { requestId: 'req-1', phase: 'delivered', policyRevision: 2 },
      ]);
      expect(broker.respond(response('req-1', ALLOW_ONCE, 2))).toEqual({
        status: 'accepted',
      });
      await expect(handle.settled).resolves.toMatchObject({
        state: 'allowed',
      });
    });

    it('a rejecting revalidation settles revalidation_failed', async () => {
      const { revisions, broker } = setup();
      const handle = openRequest(broker, portDouble(), {
        revalidate: (): Promise<ApprovalRevalidation> =>
          Promise.reject(new Error('policy unreadable')),
      });

      revisions.advance();

      await expect(handle.settled).resolves.toEqual({
        state: 'denied',
        by: 'policy',
        reason: 'revalidation_failed',
      });
    });

    it('while revalidating an allow is refused and a deny accepted', async () => {
      const { revisions, broker } = setup();
      const pendingResult = deferred<ApprovalRevalidation>();
      const handle = openRequest(broker, portDouble(), {
        revalidate: (): Promise<ApprovalRevalidation> => pendingResult.promise,
      });

      revisions.advance();
      await flush();

      expect(broker.pending()).toMatchObject([{ phase: 'revalidating' }]);
      expect(broker.respond(response('req-1', ALLOW_ONCE, 2))).toEqual({
        status: 'refused',
        reason: 'revalidating',
      });
      expect(broker.respond(response('req-1', DENY_ONCE, 1))).toEqual({
        status: 'accepted',
      });
      pendingResult.resolve('deny');
      await expect(handle.settled).resolves.toEqual({
        state: 'denied',
        by: 'client',
        decision: DENY_ONCE,
      });
    });
  });

  it('a request that times out settles expired', async () => {
    jest.useFakeTimers();
    const { waits, broker } = setup();
    const port = portDouble();
    const timed = openRequest(broker, port, { timeoutMs: 5000 });
    openRequest(broker, port, { timeoutMs: null });

    jest.advanceTimersByTime(5000);

    await expect(timed.settled).resolves.toEqual({ state: 'expired' });
    await flush();
    expect(port.withdrawn).toEqual(['req-1']);

    jest.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(waits.isOpen('req-2')).toBe(true);
  });

  it('cancellation withdraws the request and ends the wait', async () => {
    const { waits, broker } = setup();
    const port = portDouble();
    const first = openRequest(broker, port);
    const second = openRequest(broker, port);
    const third = openRequest(broker, port, { owner: 'session-2' });
    waits.open({
      waitId: 'question-1',
      kind: 'question',
      scope: SCOPE,
      sessionKey: OWNER,
    });

    expect(broker.cancel('question-1', 'turn_cancelled')).toBe(false);
    expect(broker.cancel('req-1', 'turn_cancelled')).toBe(true);
    expect(broker.cancelForOwner(OWNER, 'session_destroyed')).toBe(1);
    broker.dispose();

    await expect(first.settled).resolves.toEqual({
      state: 'cancelled',
      reason: 'turn_cancelled',
    });
    await expect(second.settled).resolves.toEqual({
      state: 'cancelled',
      reason: 'session_destroyed',
    });
    await expect(third.settled).resolves.toEqual({
      state: 'cancelled',
      reason: 'broker_disposed',
    });
    await flush();
    expect(port.withdrawn).toEqual(['req-1', 'req-2', 'req-3']);
    expect(waits.isOpen('question-1')).toBe(true);
    await expect(openRequest(broker, port).settled).resolves.toEqual({
      state: 'cancelled',
      reason: 'broker_disposed',
    });
  });

  it('with no eligible client in fail mode the request fails at once and is never delivered', async () => {
    const { broker } = setup(
      new ChatWaitLifecycle({
        presence: { attached: (): boolean => false },
        noClientMode: 'fail',
      }),
    );
    const port = portDouble();

    const handle = openRequest(broker, port);

    await expect(handle.settled).resolves.toEqual({
      state: 'failed',
      reason: 'no_client',
    });
    expect(port.delivered).toHaveLength(0);
    expect(broker.pending()).toEqual([]);
  });

  it('no path other than a valid response or a host release yields allow', async () => {
    jest.useFakeTimers();
    type Row = (
      context: ReturnType<typeof setup>,
      port: PortDouble,
    ) => ApprovalRequestHandle;
    const revalidatedAs =
      (result: ApprovalRevalidation | 'throw'): Row =>
      ({ broker, revisions }, port): ApprovalRequestHandle => {
        const handle = openRequest(broker, port, {
          revalidate: (): Promise<ApprovalRevalidation> =>
            result === 'throw'
              ? Promise.reject(new Error('unreadable'))
              : Promise.resolve(result),
        });
        revisions.advance();
        return handle;
      };
    const rows: Record<string, Row> = {
      expiry: ({ broker }, port) => {
        const handle = openRequest(broker, port, { timeoutMs: 1000 });
        jest.advanceTimersByTime(1000);
        return handle;
      },
      cancel: ({ broker }, port) => {
        const handle = openRequest(broker, port);
        broker.cancel('req-1', 'turn_cancelled');
        return handle;
      },
      cancelForOwner: ({ broker }, port) => {
        const handle = openRequest(broker, port);
        broker.cancelForOwner(OWNER, 'session_destroyed');
        return handle;
      },
      dispose: ({ broker }, port) => {
        const handle = openRequest(broker, port);
        broker.dispose();
        return handle;
      },
      'revalidation deny': revalidatedAs('deny'),
      'revalidation failed': revalidatedAs('throw'),
      'revalidation allow': revalidatedAs('allow'),
      'throwing deliver': ({ broker }, port) => {
        port.throwOn.add('deliver');
        const handle = openRequest(broker, port);
        broker.respond(response('req-1', ALLOW_ONCE, 1));
        return handle;
      },
      'throwing withdraw': ({ broker }, port) => {
        port.throwOn.add('withdraw');
        const handle = openRequest(broker, port);
        broker.cancel('req-1', 'turn_cancelled');
        return handle;
      },
      'throwing accepts': ({ broker }, port) => {
        port.throwOn.add('accepts');
        const handle = openRequest(broker, port);
        broker.respond(response('req-1', ALLOW_ONCE, 1));
        return handle;
      },
      'throwing presence': ({ broker }, port) => {
        port.presence.throws = true;
        const handle = openRequest(broker, port);
        broker.respond(response('req-1', ALLOW_ONCE, 1));
        return handle;
      },
      'allow before delivery': ({ broker }, port) => {
        port.presence.detach();
        const handle = openRequest(broker, port);
        broker.respond(response('req-1', ALLOW_ONCE, 1));
        return handle;
      },
      'allow at a stale revision': ({ broker }, port) => {
        const handle = openRequest(broker, port);
        broker.respond(response('req-1', ALLOW_ONCE, 0));
        return handle;
      },
    };

    const outcomes: Record<string, string> = {};
    const settlements: ApprovalSettlement[] = [];
    for (const [name, row] of Object.entries(rows)) {
      const context = setup();
      const port = portDouble();
      const handle = row(context, port);
      await flush();
      if (context.waits.isOpen(handle.requestId)) {
        outcomes[name] = 'pending';
        context.broker.cancel(handle.requestId, 'row_finished');
      }
      const settlement = await handle.settled;
      settlements.push(settlement);
      outcomes[name] ??= settlement.state;
    }

    const failMode = setup(
      new ChatWaitLifecycle({
        presence: { attached: (): boolean => false },
        noClientMode: 'fail',
      }),
    );
    const noClient = await openRequest(failMode.broker, portDouble()).settled;
    settlements.push(noClient);
    outcomes['fail-mode no client'] = noClient.state;
    const throwingPresentation = await openRequest(
      setup().broker,
      portDouble(),
      {
        presentation: (): string => {
          throw new Error('no card');
        },
      },
    ).settled;
    settlements.push(throwingPresentation);
    outcomes['throwing presentation'] = throwingPresentation.state;

    expect(outcomes).toEqual({
      expiry: 'expired',
      cancel: 'cancelled',
      cancelForOwner: 'cancelled',
      dispose: 'cancelled',
      'revalidation deny': 'denied',
      'revalidation failed': 'denied',
      'revalidation allow': 'pending',
      'throwing deliver': 'pending',
      'throwing withdraw': 'cancelled',
      'throwing accepts': 'pending',
      'throwing presence': 'pending',
      'allow before delivery': 'pending',
      'allow at a stale revision': 'pending',
      'fail-mode no client': 'failed',
      'throwing presentation': 'failed',
    });
    expect(settlements.filter((s) => s.state === 'allowed')).toEqual([]);
  });

  it('a host release settles without withdrawing', async () => {
    const { broker } = setup();
    const port = portDouble();
    const handle = openRequest(broker, port);

    expect(broker.resolveFromHost('req-1', 'session-2', ALLOW_ONCE)).toBe(
      false,
    );
    expect(broker.resolveFromHost('req-1', OWNER, ALLOW_ONCE)).toBe(true);

    await expect(handle.settled).resolves.toEqual({
      state: 'allowed',
      by: 'host',
      decision: ALLOW_ONCE,
    });
    await flush();
    expect(port.withdrawn).toEqual([]);
  });

  it('a new broker knows no request from a previous one', async () => {
    const before = setup();
    const handle = openRequest(before.broker, portDouble());
    expect(before.broker.respond(response('req-1', ALLOW_ONCE, 1))).toEqual({
      status: 'accepted',
    });
    await handle.settled;

    const after = setup();
    expect(after.broker.respond(response('req-1', ALLOW_ONCE, 1))).toEqual({
      status: 'refused',
      reason: 'not_found',
    });
  });
});

type LeaseAcquireParams = CanopySchemaOutput<
  typeof CoreClientLeaseAcquireParamsSchema
>;

function leaseClock(): CanopyDaemonClock & { advance(ms: number): void } {
  let now = 0;
  const timers = new Set<{ at: number; run: () => void }>();
  return {
    now: () => now,
    setTimer(run, delayMs): { cancel(): void } {
      const timer = { at: now + delayMs, run };
      timers.add(timer);
      return { cancel: () => void timers.delete(timer) };
    },
    advance(ms): void {
      now += ms;
      for (const timer of Array.from(timers).sort((a, b) => a.at - b.at))
        if (timer.at <= now && timers.delete(timer)) timer.run();
    },
  };
}

let leaseKey = 0;
function leaseParams(
  overrides: Partial<LeaseAcquireParams> = {},
): LeaseAcquireParams {
  return {
    clientInstanceId: 'client-1',
    interfaceKind: 'desktop',
    label: 'Desktop',
    interactive: true,
    foreground: true,
    renewalIntervalMs: 15_000,
    _meta: { idempotencyKey: `key-${(leaseKey += 1)}` },
    ...overrides,
  };
}

interface LeaseSinkDouble extends LeaseApprovalSink<string> {
  readonly delivered: string[];
  readonly withdrawn: string[];
}

function leaseSinkDouble(): LeaseSinkDouble {
  const sink: LeaseSinkDouble = {
    delivered: [],
    withdrawn: [],
    deliver: (connectionId, request): boolean => {
      sink.delivered.push(`${connectionId}:${request.requestId}`);
      return true;
    },
    withdraw: (connectionId, requestId): void => {
      sink.withdrawn.push(`${connectionId}:${requestId}`);
    },
  };
  return sink;
}

function leaseSetup(
  options: {
    revisions?: ApprovalAuthorityRevisions;
    revalidate?: () => Promise<ApprovalRevalidation>;
    port?: (port: ApprovalClientPort<string>) => ApprovalClientPort<string>;
  } = {},
): {
  clock: ReturnType<typeof leaseClock>;
  leases: ReturnType<typeof createCanopyLeaseRegistry>;
  broker: CoreApprovalRequests<string>;
  sink: LeaseSinkDouble;
  chatLease: { id: string | null };
  open: () => ApprovalRequestHandle;
} {
  const clock = leaseClock();
  const leases = createCanopyLeaseRegistry({}, clock);
  const chatLease: { id: string | null } = { id: null };
  const waits = new ChatWaitLifecycle({
    presence: leaseChatWaitPresence(leases, () => chatLease.id),
  });
  let next = 0;
  const broker = new CoreApprovalRequests<string>({
    waits,
    revisions: options.revisions ?? {
      current: (): number => 1,
      subscribe: (): (() => void) => (): void => undefined,
    },
    newId: (): string => `req-${(next += 1)}`,
  });
  cancelApprovalsOnLeaseEnd(leases, broker);
  const sink = leaseSinkDouble();
  const open = (): ApprovalRequestHandle => {
    const leaseId = chatLease.id;
    if (leaseId === null) throw new Error('No lease serves the chat.');
    return broker.open({
      owner: 'session-1',
      scope: SCOPE,
      presentation: (requestId): string => `card:${requestId}`,
      port: (options.port ?? ((port): ApprovalClientPort<string> => port))(
        leaseApprovalPort(leases, leaseId, sink),
      ),
      timeoutMs: null,
      revalidate:
        options.revalidate ??
        ((): Promise<ApprovalRevalidation> => Promise.resolve('prompt')),
    });
  };
  return { clock, leases, broker, sink, chatLease, open };
}

function leaseAnswer(
  requestId: string,
  decision: ApprovalResponse['decision'],
  connectionId: string,
): ApprovalResponse {
  return {
    requestId,
    scope: SCOPE,
    responderId: connectionId,
    responder: connectionId,
    policyRevision: 1,
    decision,
  };
}

describe('approvals served through an interface lease (ADR 22a rule 4)', () => {
  it('an open approval waits through the reconnect grace and is answered by its client after it reconnects', async () => {
    const { clock, leases, broker, sink, chatLease, open } = leaseSetup();
    const lease = leases.acquire('conn-1', leaseParams());
    chatLease.id = lease.leaseId;
    const handle = open();
    expect(sink.delivered).toEqual(['conn-1:req-1']);

    leases.detach('conn-1');
    await flush();
    clock.advance(9_000);
    expect(broker.respond(leaseAnswer('req-1', ALLOW_ONCE, 'conn-1'))).toEqual({
      status: 'refused',
      reason: 'not_eligible',
    });

    leases.acquire('conn-2', leaseParams({ previousLeaseId: lease.leaseId }));
    await flush();
    expect(sink.delivered).toEqual(['conn-1:req-1', 'conn-2:req-1']);
    expect(broker.respond(leaseAnswer('req-1', ALLOW_ONCE, 'conn-2'))).toEqual({
      status: 'accepted',
    });
    await expect(handle.settled).resolves.toEqual({
      state: 'allowed',
      by: 'client',
      decision: ALLOW_ONCE,
    });
    await flush();
    expect(sink.withdrawn).toEqual(['conn-1:req-1', 'conn-2:req-1']);
  });

  it('a lease that moves straight to a new connection shows the open approval there, and only there it may be answered', async () => {
    const { leases, broker, sink, chatLease, open } = leaseSetup();
    const lease = leases.acquire('conn-1', leaseParams());
    chatLease.id = lease.leaseId;
    const handle = open();

    leases.acquire('conn-2', leaseParams({ previousLeaseId: lease.leaseId }));
    await flush();
    expect(sink.delivered).toEqual(['conn-1:req-1', 'conn-2:req-1']);
    expect(broker.respond(leaseAnswer('req-1', ALLOW_ONCE, 'conn-1'))).toEqual({
      status: 'refused',
      reason: 'not_eligible',
    });
    expect(broker.respond(leaseAnswer('req-1', ALLOW_ONCE, 'conn-2'))).toEqual({
      status: 'accepted',
    });
    await expect(handle.settled).resolves.toMatchObject({ state: 'allowed' });
  });

  it('when its lease is evicted after the grace or released, an open approval is denied and taken down where it was shown', async () => {
    const { clock, leases, sink, chatLease, open } = leaseSetup();
    const evicted = leases.acquire('conn-1', leaseParams());
    chatLease.id = evicted.leaseId;
    const first = open();
    leases.detach('conn-1');
    await flush();
    clock.advance(10_000);
    await expect(first.settled).resolves.toEqual({
      state: 'cancelled',
      reason: APPROVAL_LEASE_ENDED_REASON,
    });
    await flush();
    expect(sink.withdrawn).toEqual(['conn-1:req-1']);

    const released = leases.acquire(
      'conn-2',
      leaseParams({ clientInstanceId: 'client-2' }),
    );
    chatLease.id = released.leaseId;
    const second = open();
    leases.release('conn-2');
    await expect(second.settled).resolves.toEqual({
      state: 'cancelled',
      reason: APPROVAL_LEASE_ENDED_REASON,
    });
    await flush();
    expect(sink.delivered).toEqual(['conn-1:req-1', 'conn-2:req-2']);
    expect(sink.withdrawn).toEqual(['conn-1:req-1', 'conn-2:req-2']);
  });

  it('a new approval while its lease is inside the grace fails at once with no client', async () => {
    const { leases, sink, chatLease, open } = leaseSetup();
    const lease = leases.acquire('conn-1', leaseParams());
    chatLease.id = lease.leaseId;
    leases.detach('conn-1');
    const handle = open();
    await expect(handle.settled).resolves.toEqual({
      state: 'failed',
      reason: 'no_client',
    });
    expect(sink.delivered).toEqual([]);
  });

  it("an answer from another lease's connection is refused and the request stays open", async () => {
    const { leases, broker, chatLease, open } = leaseSetup();
    const lease = leases.acquire('conn-1', leaseParams());
    leases.acquire('conn-b', leaseParams({ clientInstanceId: 'client-2' }));
    chatLease.id = lease.leaseId;
    const handle = open();
    expect(broker.respond(leaseAnswer('req-1', ALLOW_ONCE, 'conn-b'))).toEqual({
      status: 'refused',
      reason: 'not_eligible',
    });
    expect(broker.pending().map((request) => request.requestId)).toEqual([
      'req-1',
    ]);
    expect(broker.respond(leaseAnswer('req-1', DENY_ONCE, 'conn-1'))).toEqual({
      status: 'accepted',
    });
    await expect(handle.settled).resolves.toEqual({
      state: 'denied',
      by: 'client',
      decision: DENY_ONCE,
    });
  });

  it('a lease that moves while its approval revalidates shows it on the new connection once revalidation settles', async () => {
    let revision = 1;
    const onRevision = new Set<(revision: number) => void>();
    let detachWaits = 0;
    const { leases, broker, sink, chatLease, open } = leaseSetup({
      revisions: {
        current: (): number => revision,
        subscribe: (listener): (() => void) => {
          onRevision.add(listener);
          return (): void => {
            onRevision.delete(listener);
          };
        },
      },
      revalidate: (): Promise<ApprovalRevalidation> =>
        new Promise((resolve) => {
          setTimeout(() => resolve('prompt'), 0);
        }),
      port: (port): ApprovalClientPort<string> => ({
        ...port,
        presence: {
          ...port.presence,
          whenDetached: (signal): Promise<void> => {
            detachWaits += 1;
            if (detachWaits > 20) throw new Error('presence never yields');
            return port.presence.whenDetached(signal);
          },
        },
      }),
    });
    const lease = leases.acquire('conn-1', leaseParams());
    chatLease.id = lease.leaseId;
    const handle = open();
    expect(sink.delivered).toEqual(['conn-1:req-1']);

    revision = 2;
    for (const listener of onRevision) listener(revision);
    leases.acquire('conn-2', leaseParams({ previousLeaseId: lease.leaseId }));
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    await flush();

    expect(detachWaits).toBeLessThanOrEqual(3);
    expect(sink.delivered).toEqual(['conn-1:req-1', 'conn-2:req-1']);
    const answer = (responder: string): ApprovalResponse => ({
      ...leaseAnswer('req-1', ALLOW_ONCE, responder),
      policyRevision: 2,
    });
    expect(broker.respond(answer('conn-1'))).toEqual({
      status: 'refused',
      reason: 'not_eligible',
    });
    expect(broker.respond(answer('conn-2'))).toEqual({ status: 'accepted' });
    await expect(handle.settled).resolves.toMatchObject({ state: 'allowed' });
  });
});

describe('core-daemon pending approval module', () => {
  const PRESENTATION = {
    provider: 'claude',
    title: 'Run ls',
    details: { kind: 'tool' as const, toolName: 'Bash' },
    projectId: SCOPE.workspaceId,
    worktreeId: SCOPE.worktreeId,
    chatId: SCOPE.chatId,
  };
  const IDS = {
    projectId: SCOPE.workspaceId,
    worktreeId: SCOPE.worktreeId,
    chatId: SCOPE.chatId,
  };

  function harness(): {
    instruction: (op: string, params: unknown, signal?: AbortSignal) => unknown;
    open: (
      requestId: string,
      presentation?: object,
    ) => Promise<CoreApprovalPendingOpenResult>;
    events: CoreApprovalPendingEventItem[];
    closeStream: () => Promise<void>;
    pendingIds: () => string[];
  } {
    const module = createDaemonApprovalPendingModule();
    const definitions: Readonly<
      Record<string, { params: { parse(value: unknown): unknown } }>
    > = CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS;
    const context = (
      signal: AbortSignal = new AbortController().signal,
    ): CanopyHandlerContext => ({
      requestId: 'call',
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:approval-host',
        authorityId: 'authority',
        interfaceKind: 'desktop',
        grants: [],
      },
      metadata: {},
      signal,
    });
    const instruction = (
      op: string,
      params: unknown,
      signal?: AbortSignal,
    ): unknown => {
      const handler = module.handlers.instructions[op];
      const definition = definitions[op];
      if (!handler || !definition) throw new Error(op);
      return handler(definition.params.parse(params), context(signal));
    };
    const pendingIds = (): string[] => {
      const list = module.handlers.queries['core.approval.pending.list'];
      if (!list) throw new Error('no list query');
      const result = CORE_APPROVAL_PENDING_QUERY_DEFINITIONS[
        'core.approval.pending.list'
      ].result.parse(list({ ...IDS, chatId: null }, context()));
      return result.pending.map(({ requestId }) => requestId);
    };
    const events: CoreApprovalPendingEventItem[] = [];
    const stream = module.handlers.streams['core.approval.pending.events'];
    if (!stream) throw new Error('no events stream');
    const cleanup = stream({ ...IDS, cursor: null }, context(), {
      emit: (item) => {
        events.push(item as CoreApprovalPendingEventItem);
        return null;
      },
      emitAt: () => null,
      end: () => undefined,
      endAt: () => undefined,
    });
    return {
      instruction,
      events,
      closeStream: async () => {
        (await cleanup)?.();
      },
      pendingIds,
      open: (requestId, presentation = PRESENTATION) =>
        instruction('core.approval.pending.open', {
          requestId,
          presentation,
          sessionKey: OWNER,
          timeoutMs: null,
        }) as Promise<CoreApprovalPendingOpenResult>,
    };
  }

  const flush = async (): Promise<void> => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };
  const delivered = (
    events: CoreApprovalPendingEventItem[],
    requestId: string,
  ): number[] =>
    events.flatMap((event) =>
      event.kind === 'deliver' && event.requestId === requestId
        ? [event.policyRevision]
        : [],
    );

  it('lists every open request at once, and for a paired device leaves out a workflow assistant (CAN-9909)', async () => {
    const module = createDaemonApprovalPendingModule({
      holdsWithoutClient: () => true,
    });
    const turns = new AbortController();
    const context: CanopyHandlerContext = {
      requestId: 'call',
      caller: {
        principalId: 'core',
        clientInstanceId: 'daemon-chat-turn-approvals',
        authorityId: 'authority',
        interfaceKind: 'daemon',
        grants: [],
      },
      metadata: {},
      signal: turns.signal,
    };
    const open = module.handlers.instructions['core.approval.pending.open'];
    const list = module.handlers.queries['core.approval.pending.list'];
    if (!open || !list) throw new Error('no handlers');
    const { params, result } =
      CORE_APPROVAL_PENDING_QUERY_DEFINITIONS['core.approval.pending.list'];
    const EVERY = { projectId: null, worktreeId: null, chatId: null };
    const listed = (query: object): string[] =>
      result
        .parse(list(params.parse({ ...EVERY, ...query }), context))
        .pending.map(({ requestId }) => requestId);
    const requests: readonly (readonly [string, object])[] = [
      ['ordinary', IDS],
      ['elsewhere', { ...IDS, projectId: 'project-2', worktreeId: 'wt-2' }],
      [
        'workflow',
        { ...IDS, worktreeId: 'WF-0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b' },
      ],
      ['archived-workflow', { ...IDS, worktreeId: 'wf-legacy-quarantine-v1' }],
    ];
    const settled = requests.map(([requestId, ids]) =>
      Promise.resolve(
        open(
          CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS[
            'core.approval.pending.open'
          ].params.parse({
            requestId,
            presentation: { ...PRESENTATION, ...ids },
            sessionKey: OWNER,
            timeoutMs: 60_000,
          }),
          context,
        ),
      ),
    );
    await flush();
    expect(listed({})).toEqual([
      'ordinary',
      'elsewhere',
      'workflow',
      'archived-workflow',
    ]);
    expect(listed({ forPairedDevice: true })).toEqual([
      'ordinary',
      'elsewhere',
    ]);
    expect(listed({ ...IDS, chatId: null })).toEqual(['ordinary']);
    for (const half of [
      { projectId: IDS.projectId },
      { worktreeId: IDS.worktreeId },
      { chatId: IDS.chatId },
    ])
      expect(params.safeParse({ ...EVERY, ...half }).success).toBe(false);
    expect(module.schemaRevisions).toMatchObject({
      'core.approval.pending.list': 3,
    });
    turns.abort();
    await Promise.all(settled);
  });

  it('CAN-9907: names the file of a secret use to an app that reads it, and sends an older one a card it can still parse', async () => {
    const module = createDaemonApprovalPendingModule({
      holdsWithoutClient: ({ interfaceKind }) => interfaceKind === 'daemon',
    });
    const turn = new AbortController();
    const context = (
      interfaceKind: 'daemon' | 'desktop',
    ): CanopyHandlerContext => ({
      requestId: 'call',
      caller: {
        principalId: 'caller',
        clientInstanceId: 'caller',
        authorityId: 'authority',
        interfaceKind,
        grants: [],
      },
      metadata: {},
      signal: turn.signal,
    });
    const open = module.handlers.instructions['core.approval.pending.open'];
    const list = module.handlers.queries['core.approval.pending.list'];
    const stream = module.handlers.streams['core.approval.pending.events'];
    if (!open || !list || !stream) throw new Error('no handlers');
    const older = {
      kind: 'agent-secret-use',
      tool: 'WriteSecretsFile',
      secretNames: ['API_KEY'],
    };
    const newer = { ...older, displayPath: 'config/.env.local' };
    const subscribe = async (asks: object): Promise<unknown[]> => {
      const got: unknown[] = [];
      await stream({ ...IDS, cursor: null, ...asks }, context('desktop'), {
        emit: (item) => {
          got.push(item);
          return null;
        },
        emitAt: () => null,
        end: () => undefined,
        endAt: () => undefined,
      });
      return got;
    };
    const early = [
      await subscribe({}),
      await subscribe({ secretPlaces: true }),
    ];
    const settled = Promise.resolve(
      open(
        {
          requestId: 'req-secret',
          presentation: { ...PRESENTATION, details: newer },
          sessionKey: OWNER,
          timeoutMs: 60_000,
        },
        context('daemon'),
      ),
    );
    await flush();
    const late = [await subscribe({}), await subscribe({ secretPlaces: true })];
    for (const [old, current] of [early, late]) {
      expect(old).toMatchObject([{ kind: 'deliver' }]);
      expect(old).toEqual([
        expect.objectContaining({
          presentation: { ...PRESENTATION, details: older },
        }),
      ]);
      expect(current).toMatchObject([{ presentation: { details: newer } }]);
    }
    const listed = (asks: object): unknown =>
      list({ ...IDS, chatId: null, ...asks }, context('desktop'));
    expect(listed({})).toEqual({
      pending: [
        expect.objectContaining({
          presentation: { ...PRESENTATION, details: older },
        }),
      ],
    });
    expect(listed({ secretPlaces: true })).toMatchObject({
      pending: [{ presentation: { details: newer } }],
    });
    expect(module.schemaRevisions).toEqual({
      'core.approval.pending.events': 2,
      'core.approval.pending.list': 3,
      'core.approval.pending.open': 3,
    });
    turn.abort();
    await settled;
  });

  it('settles a deny verdict from revise as policy_denied and refuses a later allow', async () => {
    const { instruction, open, events } = harness();
    const settled = open('req-deny');
    await flush();
    const [revision] = delivered(events, 'req-deny');
    instruction('core.approval.pending.revise', {
      verdicts: [{ requestId: 'req-deny', result: 'deny' }],
    });
    await expect(settled).resolves.toEqual({
      state: 'denied',
      by: 'policy',
      reason: 'policy_denied',
    });
    expect(
      instruction('core.approval.pending.respond', {
        requestId: 'req-deny',
        ...IDS,
        decision: ALLOW_ONCE,
        policyRevision: revision,
        _meta: { idempotencyKey: 'late' },
      }),
    ).toEqual({ settled: false });
  });

  it('settles a failed verdict as revalidation_failed and re-delivers a request with none', async () => {
    const { instruction, open, events } = harness();
    const failed = open('req-failed');
    const kept = open('req-kept');
    await flush();
    instruction('core.approval.pending.revise', {
      verdicts: [{ requestId: 'req-failed', result: 'failed' }],
    });
    await expect(failed).resolves.toEqual({
      state: 'denied',
      by: 'policy',
      reason: 'revalidation_failed',
    });
    await flush();
    const revisions = delivered(events, 'req-kept');
    expect(revisions).toEqual([0, 1]);
    expect(
      instruction('core.approval.pending.respond', {
        requestId: 'req-kept',
        ...IDS,
        decision: ALLOW_ONCE,
        policyRevision: 0,
        _meta: { idempotencyKey: 'stale' },
      }),
    ).toEqual({ settled: false });
    expect(
      instruction('core.approval.pending.respond', {
        requestId: 'req-kept',
        ...IDS,
        decision: {
          ...ALLOW_ONCE,
          scope: 'session',
          target: { kind: 'command', pattern: 'ls' },
        },
        policyRevision: 1,
        _meta: { idempotencyKey: 'current' },
      }),
    ).toEqual({ settled: true });
    await expect(kept).resolves.toEqual({
      state: 'allowed',
      by: 'client',
      secret: null,
      decision: {
        behavior: 'allow',
        scope: 'session',
        target: { kind: 'command', pattern: 'ls' },
      },
    });
  });

  it('refuses a host release decided under an older host authority revision', async () => {
    const { instruction, open } = harness();
    const settled = open('req-release');
    await flush();
    instruction('core.approval.pending.revise', { authorityRevision: 7 });
    await flush();
    expect(
      instruction('core.approval.pending.hostRelease', {
        requestId: 'req-release',
        sessionKey: OWNER,
        decision: ALLOW_ONCE,
        authorityRevision: 6,
      }),
    ).toEqual({ settled: false });
    expect(
      instruction('core.approval.pending.hostRelease', {
        requestId: 'req-release',
        sessionKey: 'another-session',
        decision: ALLOW_ONCE,
        authorityRevision: 7,
      }),
    ).toEqual({ settled: false });
    expect(
      instruction('core.approval.pending.hostRelease', {
        requestId: 'req-release',
        sessionKey: OWNER,
        decision: ALLOW_ONCE,
        authorityRevision: 7,
      }),
    ).toEqual({ settled: true });
    await expect(settled).resolves.toMatchObject({
      state: 'allowed',
      by: 'host',
    });
  });

  it('events delivery returns at once, reports the settlement on the stream, and is cancelled once no subscription covers it', async () => {
    const { instruction, events, closeStream, pendingIds } = harness();
    const opened = await (instruction('core.approval.pending.open', {
      requestId: 'req-events',
      presentation: PRESENTATION,
      sessionKey: OWNER,
      timeoutMs: null,
      delivery: 'events',
    }) as Promise<CoreApprovalPendingOpenResult>);
    expect(opened).toEqual({ state: 'open' });
    await flush();
    expect(delivered(events, 'req-events')).toEqual([0]);
    expect(
      instruction('core.approval.pending.respond', {
        requestId: 'req-events',
        ...IDS,
        decision: ALLOW_ONCE,
        policyRevision: 0,
        _meta: { idempotencyKey: 'events-allow' },
      }),
    ).toEqual({ settled: true });
    await flush();
    expect(
      events.find(
        (event) => event.kind === 'settled' && event.requestId === 'req-events',
      ),
    ).toMatchObject({ settlement: { state: 'allowed', by: 'client' } });

    await instruction('core.approval.pending.open', {
      requestId: 'req-orphan',
      presentation: PRESENTATION,
      sessionKey: OWNER,
      timeoutMs: null,
      delivery: 'events',
    });
    await flush();
    expect(pendingIds()).toEqual(['req-orphan']);
    await closeStream();
    await flush();
    expect(pendingIds()).toEqual([]);
  });

  it('replays a keyed respond and refuses the same key with other params', async () => {
    const { instruction, open } = harness();
    const settled = open('req-keyed');
    await flush();
    const respond = (decision: object, key: string): unknown =>
      instruction('core.approval.pending.respond', {
        requestId: 'req-keyed',
        ...IDS,
        decision,
        policyRevision: 0,
        _meta: { idempotencyKey: key },
      });
    expect(respond(ALLOW_ONCE, 'key-1')).toEqual({ settled: true });
    expect(respond(ALLOW_ONCE, 'key-1')).toEqual({ settled: true });
    let conflict: unknown;
    try {
      respond(DENY_ONCE, 'key-1');
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toBeInstanceOf(CanopyOperationError);
    expect(
      conflict instanceof CanopyOperationError ? conflict.payload.kind : null,
    ).toBe('conflict');
    expect(respond(DENY_ONCE, 'key-2')).toEqual({ settled: false });
    await expect(settled).resolves.toMatchObject({ state: 'allowed' });
  });

  it("takes a secret only through secretInput, at the card's own revision", async () => {
    const { instruction, open, events } = harness();
    const bindingId = 'binding-1';
    const settled = open('req-secret', {
      ...PRESENTATION,
      secretInput: { kind: 'secret-input', bindingId, label: 'API key' },
    });
    await flush();
    const secret = (policyRevision: number | null): unknown =>
      instruction('core.approval.pending.secretInput', {
        requestId: 'req-secret',
        bindingId,
        ...IDS,
        secret: 'sk-test',
        policyRevision,
      });
    expect(
      instruction('core.approval.pending.hostRelease', {
        requestId: 'req-secret',
        sessionKey: OWNER,
        decision: ALLOW_ONCE,
      }),
    ).toEqual({ settled: false });
    expect(
      instruction('core.approval.pending.respond', {
        requestId: 'req-secret',
        ...IDS,
        decision: ALLOW_ONCE,
        policyRevision: 0,
        _meta: { idempotencyKey: 'plain-allow' },
      }),
    ).toEqual({ settled: false });
    instruction('core.approval.pending.revise', {});
    await flush();
    expect(delivered(events, 'req-secret')).toEqual([0, 1]);
    expect(secret(0)).toEqual({ settled: false });
    expect(secret(null)).toEqual({ settled: false });
    expect(secret(1)).toEqual({ settled: true });
    await expect(settled).resolves.toMatchObject({
      state: 'allowed',
      by: 'client',
      secret: 'sk-test',
    });
  });

  it('applies a revise deny or failed verdict that arrives before open, preventing a later allow', async () => {
    const { instruction, events, pendingIds } = harness();
    instruction('core.approval.pending.revise', {
      verdicts: [
        { requestId: 'req-early-deny', result: 'deny' },
        { requestId: 'req-early-failed', result: 'failed' },
      ],
      authorityRevision: 2,
    });

    const denied = await (instruction('core.approval.pending.open', {
      requestId: 'req-early-deny',
      presentation: PRESENTATION,
      sessionKey: OWNER,
      timeoutMs: null,
      delivery: 'events',
    }) as Promise<CoreApprovalPendingOpenResult>);
    expect(denied).toEqual({
      state: 'denied',
      by: 'policy',
      reason: 'policy_denied',
    });

    const failed = await (instruction('core.approval.pending.open', {
      requestId: 'req-early-failed',
      presentation: PRESENTATION,
      sessionKey: OWNER,
      timeoutMs: null,
      delivery: 'wait',
    }) as Promise<CoreApprovalPendingOpenResult>);
    expect(failed).toEqual({
      state: 'denied',
      by: 'policy',
      reason: 'revalidation_failed',
    });

    expect(pendingIds()).toEqual([]);
    expect(delivered(events, 'req-early-deny')).toEqual([]);
    expect(delivered(events, 'req-early-failed')).toEqual([]);
    expect(
      instruction('core.approval.pending.respond', {
        requestId: 'req-early-deny',
        ...IDS,
        decision: ALLOW_ONCE,
        policyRevision: 1,
        _meta: { idempotencyKey: 'late-allow' },
      }),
    ).toEqual({ settled: false });
  });

  it('remembers a cancel that arrives before an events-mode open and leaves no orphan', async () => {
    const { instruction, events, pendingIds } = harness();
    await instruction('core.approval.pending.open', {
      requestId: 'req-sibling',
      presentation: PRESENTATION,
      sessionKey: OWNER,
      timeoutMs: null,
      delivery: 'events',
    });
    expect(
      instruction('core.approval.pending.cancel', {
        requestId: 'req-early-cancel',
        reason: 'turn_cancelled',
      }),
    ).toEqual({ cancelled: false });

    const opened = await (instruction('core.approval.pending.open', {
      requestId: 'req-early-cancel',
      presentation: PRESENTATION,
      sessionKey: OWNER,
      timeoutMs: null,
      delivery: 'events',
    }) as Promise<CoreApprovalPendingOpenResult>);
    expect(opened).toEqual({ state: 'cancelled', reason: 'turn_cancelled' });
    expect(delivered(events, 'req-early-cancel')).toEqual([]);
    expect(pendingIds()).toEqual(['req-sibling']);

    const aborted = new AbortController();
    aborted.abort('cancelled');
    const abortedOpen = await (instruction(
      'core.approval.pending.open',
      {
        requestId: 'req-aborted-open',
        presentation: PRESENTATION,
        sessionKey: OWNER,
        timeoutMs: null,
        delivery: 'events',
      },
      aborted.signal,
    ) as Promise<CoreApprovalPendingOpenResult>);
    expect(abortedOpen).toEqual({
      state: 'cancelled',
      reason: 'host_disconnected',
    });
    expect(pendingIds()).toEqual(['req-sibling']);
  });

  it('rejects host filesystem paths in the pending presentation schema', () => {
    const schema =
      CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS[
        'core.approval.pending.open'
      ].params;
    const withDetails = (details: object): boolean =>
      schema.safeParse({
        requestId: 'req-paths',
        sessionKey: OWNER,
        timeoutMs: null,
        presentation: { ...PRESENTATION, details },
      }).success;

    expect(withDetails({ kind: 'command', command: 'ls', cwd: '/tmp' })).toBe(
      false,
    );
    expect(
      withDetails({ kind: 'file-write', path: '/tmp/a.ts', displayPath: 'a' }),
    ).toBe(false);
    expect(
      withDetails({ kind: 'tool', toolName: 'Read', path: '/tmp/a.ts' }),
    ).toBe(false);
    expect(
      withDetails({
        kind: 'agent-secret-use',
        tool: 'RunWithSecrets',
        cwd: '/tmp',
        secretNames: ['API_KEY'],
      }),
    ).toBe(false);
    expect(
      withDetails({
        kind: 'agent-secret-use',
        tool: 'WriteSecretsFile',
        path: '/tmp/.env',
        secretNames: ['API_KEY'],
      }),
    ).toBe(false);
    expect(
      withDetails({
        kind: 'agent-secret-use',
        tool: 'RunWithSecrets',
        command: 'echo ok',
        secretNames: ['API_KEY'],
      }),
    ).toBe(true);
    for (const [displayPath, fits] of [
      ['config/.env.local', true],
      ['/tmp/.env', false],
      ['C:/tmp/.env', false],
      ['../.env', false],
    ] as const)
      for (const field of ['displayPath', 'displayFolder'])
        expect(
          withDetails({
            kind: 'agent-secret-use',
            tool: 'WriteSecretsFile',
            [field]: displayPath,
            secretNames: ['API_KEY'],
          }),
        ).toBe(fits);
  });

  it('keeps early policy denies across unknown cancel floods, ignores late cancels after settle, and expires stale entries', async () => {
    jest.useFakeTimers();
    try {
      const { instruction, pendingIds } = harness();

      await instruction('core.approval.pending.open', {
        requestId: 'req-done',
        presentation: PRESENTATION,
        sessionKey: OWNER,
        timeoutMs: null,
        delivery: 'events',
      });
      expect(
        instruction('core.approval.pending.respond', {
          requestId: 'req-done',
          ...IDS,
          decision: ALLOW_ONCE,
          policyRevision: 0,
          _meta: { idempotencyKey: 'done-allow' },
        }),
      ).toEqual({ settled: true });
      await flush();
      expect(
        instruction('core.approval.pending.cancel', {
          requestId: 'req-done',
          reason: 'late_cancel',
        }),
      ).toEqual({ cancelled: false });

      instruction('core.approval.pending.revise', {
        verdicts: [{ requestId: 'req-protected-deny', result: 'deny' }],
        authorityRevision: 3,
      });
      for (let i = 0; i < 1100; i += 1) {
        instruction('core.approval.pending.cancel', {
          requestId: `req-noise-${i}`,
          reason: 'noise',
        });
      }
      const denied = await (instruction('core.approval.pending.open', {
        requestId: 'req-protected-deny',
        presentation: PRESENTATION,
        sessionKey: OWNER,
        timeoutMs: null,
        delivery: 'events',
      }) as Promise<CoreApprovalPendingOpenResult>);
      expect(denied).toEqual({
        state: 'denied',
        by: 'policy',
        reason: 'policy_denied',
      });

      instruction('core.approval.pending.cancel', {
        requestId: 'req-ttl',
        reason: 'stale_cancel',
      });
      jest.advanceTimersByTime(61_000);
      const openedAfterTtl = await (instruction('core.approval.pending.open', {
        requestId: 'req-ttl',
        presentation: PRESENTATION,
        sessionKey: OWNER,
        timeoutMs: null,
        delivery: 'events',
      }) as Promise<CoreApprovalPendingOpenResult>);
      expect(openedAfterTtl).toEqual({ state: 'open' });
      expect(pendingIds()).toEqual(['req-ttl']);
      instruction('core.approval.pending.cancel', {
        requestId: 'req-ttl',
        reason: 'cleanup',
      });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('approvals that wait for an app to connect (CAN-10760)', () => {
  const CORE = 'core-turns';
  const CHAT = {
    projectId: SCOPE.workspaceId,
    worktreeId: SCOPE.worktreeId,
    chatId: SCOPE.chatId,
  };

  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  const presenceSeen = (): Promise<void> => jest.advanceTimersByTimeAsync(60);

  async function stateOf<T>(settled: Promise<T>): Promise<T | 'open'> {
    let state: T | 'open' = 'open';
    void settled.then((value) => {
      state = value;
    });
    await jest.advanceTimersByTimeAsync(0);
    return state;
  }

  function ownTurns(): {
    stopping: AbortController;
    open: (
      requestId: string,
      options?: { chatId?: string; signal?: AbortSignal },
    ) => Promise<CoreApprovalPendingOpenResult>;
    connect: (
      client: string,
      chatId?: string,
    ) => Promise<{ shown: string[]; leave: () => void }>;
    answer: (
      requestId: string,
      client: string,
      behavior: 'allow' | 'deny',
      key?: string,
    ) => unknown;
    pending: () => string[];
  } {
    const stopping = new AbortController();
    const handlers = createApprovalPendingHandlers({
      holdsWithoutClient: (caller) => caller.clientInstanceId === CORE,
      stopping: stopping.signal,
    });
    const context = (
      clientInstanceId: string,
      signal: AbortSignal = new AbortController().signal,
    ): CanopyHandlerContext => ({
      requestId: 'call',
      caller: {
        principalId: 'local-user',
        clientInstanceId,
        authorityId: 'authority',
        interfaceKind: 'desktop',
        grants: [],
      },
      metadata: {},
      signal,
    });
    return {
      stopping,
      open: async (requestId, { chatId = CHAT.chatId, signal } = {}) =>
        handlers.instructions['core.approval.pending.open'](
          {
            requestId,
            presentation: {
              provider: 'claude',
              title: 'Run ls',
              details: { kind: 'tool', toolName: 'Bash' },
              ...CHAT,
              chatId,
            },
            sessionKey: OWNER,
            timeoutMs: 600_000,
            delivery: 'wait',
          },
          context(CORE, signal),
        ),
      connect: async (client, chatId) => {
        const shown: string[] = [];
        const cleanup = await handlers.streams['core.approval.pending.events'](
          { ...CHAT, chatId: chatId ?? null, cursor: null },
          context(client),
          {
            emit: (item) => {
              if (item.kind === 'deliver') shown.push(item.requestId);
              return null;
            },
            emitAt: () => null,
            end: () => undefined,
            endAt: () => undefined,
          },
        );
        return { shown, leave: () => cleanup?.() };
      },
      answer: (requestId, client, behavior, key = behavior) =>
        handlers.instructions['core.approval.pending.respond'](
          {
            requestId,
            ...CHAT,
            decision: { behavior, scope: 'once' },
            policyRevision: 0,
            _meta: { idempotencyKey: `${client}-${requestId}-${key}` },
          },
          context(client),
        ),
      pending: () =>
        CORE_APPROVAL_PENDING_QUERY_DEFINITIONS[
          'core.approval.pending.list'
        ].result
          .parse(
            handlers.queries['core.approval.pending.list'](
              { ...CHAT, chatId: null },
              context('reader'),
            ),
          )
          .pending.map(({ requestId }) => requestId),
    };
  }

  it('holds a request asked with no app, shows it to the one that connects, and allows only on its answer', async () => {
    const core = ownTurns();
    const held = core.open('held');
    await jest.advanceTimersByTimeAsync(60_000);
    expect(await stateOf(held)).toBe('open');
    expect(core.pending()).toEqual(['held']);
    expect(core.answer('held', 'app', 'allow', 'early')).toEqual({
      settled: false,
    });
    const app = await core.connect('app');
    expect(app.shown).toEqual(['held']);
    await presenceSeen();
    expect(await stateOf(held)).toBe('open');
    expect(core.answer('held', 'app', 'allow')).toEqual({ settled: true });
    expect(await stateOf(held)).toMatchObject({
      state: 'allowed',
      by: 'client',
    });
  });

  it('keeps an open request while its app is away, and counts one answer: not the old connection, not a second one, and never for another request', async () => {
    const core = ownTurns();
    const first = await core.connect('old-app');
    const kept = core.open('kept');
    expect(first.shown).toEqual(['kept']);
    first.leave();
    await presenceSeen();
    expect(await stateOf(kept)).toBe('open');
    expect(core.answer('kept', 'old-app', 'allow', 'late')).toEqual({
      settled: false,
    });
    const second = await core.connect('new-app');
    expect(second.shown).toEqual(['kept']);
    await presenceSeen();
    const other = core.open('other');
    await presenceSeen();
    expect(core.answer('kept', 'new-app', 'deny')).toEqual({ settled: true });
    expect(core.answer('kept', 'old-app', 'allow')).toEqual({
      settled: false,
    });
    expect(core.answer('kept', 'new-app', 'allow')).toEqual({
      settled: false,
    });
    expect(await stateOf(kept)).toMatchObject({ state: 'denied' });
    expect(await stateOf(other)).toBe('open');
    expect(core.pending()).toEqual(['other']);
    core.stopping.abort();
  });

  it('withdraws a held request when its turn stops: a later app neither sees nor answers it', async () => {
    const core = ownTurns();
    const turn = new AbortController();
    const held = core.open('held', { signal: turn.signal });
    expect(await stateOf(held)).toBe('open');
    turn.abort();
    expect(await stateOf(held)).toEqual({
      state: 'cancelled',
      reason: 'host_disconnected',
    });
    const app = await core.connect('app');
    await presenceSeen();
    expect(app.shown).toEqual([]);
    expect(core.answer('held', 'app', 'allow')).toEqual({ settled: false });
  });

  it('ends every request of its own turns at once as the core stops, held or shown, and opens no more', async () => {
    const core = ownTurns();
    const app = await core.connect('app', 'chat-shown');
    const held = core.open('held');
    const shown = core.open('shown', { chatId: 'chat-shown' });
    expect(app.shown).toEqual(['shown']);
    core.stopping.abort();
    const ended = {
      state: 'cancelled',
      reason: APPROVAL_PENDING_STOPPING_REASON,
    };
    expect(await stateOf(held)).toEqual(ended);
    expect(await stateOf(shown)).toEqual(ended);
    expect(await stateOf(core.open('late'))).toEqual(ended);
    expect(core.pending()).toEqual([]);
  });

  it('holds so many requests and denies the next, but still asks where an app is connected', async () => {
    const core = ownTurns();
    const first = new AbortController();
    const held = core.open('held-0', { signal: first.signal });
    for (let i = 1; i < APPROVAL_PENDING_HELD_MAX; i += 1)
      void core.open(`held-${i}`);
    expect(core.pending()).toHaveLength(256);
    expect(await stateOf(core.open('over'))).toEqual({
      state: 'failed',
      reason: APPROVAL_PENDING_HELD_MAX_REASON,
    });
    expect(core.pending()).toHaveLength(256);
    const app = await core.connect('app', 'chat-shown');
    const shown = core.open('shown', { chatId: 'chat-shown' });
    expect(await stateOf(shown)).toBe('open');
    expect(app.shown).toEqual(['shown']);
    first.abort();
    expect(await stateOf(held)).toMatchObject({ state: 'cancelled' });
    expect(await stateOf(core.open('next'))).toBe('open');
    core.stopping.abort();
  });

  it('never makes an unattended worker wait: a check whose app leaves is denied at once, and no later app is asked', async () => {
    const broker = new AgentHostRequestBroker();
    const port = createClaudeWorkerToolApprovalPort(broker);
    const asked: string[] = [];
    const leave = broker.subscribe(
      (item) => {
        if ('withdrawn' in item) return;
        asked.push(item.request.kind);
        if (item.request.kind === 'claudeWorker.approval.open')
          broker.respond(item.requestId, {
            status: 'claudeWorker.approval.opened',
          });
      },
      () => undefined,
    );
    const worker = await port.open({
      workerSessionId: 'worker-1',
      cwd: '/work',
      mode: 'ask',
      planMode: false,
      allowances: [],
    });
    const call = { toolName: 'Bash', toolInput: { command: 'ls' } };
    const check = worker.decide(call);
    expect(await stateOf(check)).toBe('open');
    leave();
    const denied = {
      decision: 'deny',
      message: APPROVAL_UNAVAILABLE_MESSAGE,
      reason: APPROVAL_UNAVAILABLE_REASON,
    };
    expect(await stateOf(check)).toEqual(denied);
    expect(await stateOf(worker.decide(call))).toEqual(denied);
    const later: unknown[] = [];
    broker.subscribe(
      (item) => later.push(item),
      () => undefined,
    );
    expect(await stateOf(worker.decide(call))).toEqual(denied);
    expect(asked).toEqual([
      'claudeWorker.approval.open',
      'claudeWorker.approval.check',
    ]);
    expect(later).toEqual([]);
    port.close();
    broker.close();
  });
});

registerApprovalsPersistenceWin32Suite();
registerClaudeWorkerSchemaConfigSuite();

describe('approval rules list projection (CAN-9909)', () => {
  it('lists an oversized stored pattern cut to the protocol bound, so the row stays removable, instead of failing the list', async () => {
    const { portableRulesForList } = await import('../approval-rules-handlers');
    const createdAt = '2026-12-19T00:00:00.000Z';
    const listed = portableRulesForList([
      {
        id: 'oversized',
        behavior: 'allow',
        target: { kind: 'command', pattern: 'x'.repeat(16385) },
        createdAt,
        origin: 'settings',
      },
      {
        id: 'kept',
        behavior: 'deny',
        target: { kind: 'command', pattern: 'rm -rf *' },
        createdAt,
        origin: 'settings',
      },
    ]);
    expect(listed.map((rule) => rule.id)).toEqual(['oversized', 'kept']);
    const [oversized] = listed;
    expect(oversized?.target).toEqual({
      kind: 'command',
      pattern: `${'x'.repeat(16383)}\u2026`,
    });
  });
});

describe('a repository approvals file that cannot be read (CAN-9907)', () => {
  type Verdict = Awaited<
    ReturnType<WorkspaceApprovalsManifestHost['canopyJson']['read']>
  >;

  async function startWith(
    repoRoot: () => Promise<string | undefined>,
    verdict: Verdict,
  ): Promise<{ status: string; mode: string }> {
    const reader = createWorkspaceApprovalsManifestReader({
      resolveRepoRoot: repoRoot,
      canopyJson: {
        candidates: () => [],
        read: () => Promise.resolve(verdict),
      },
      revisions: createApprovalRuleRevisions(),
    });
    try {
      const manifest = await reader.readWorkspaceApprovalsManifest('ws-1');
      return {
        status: manifest.status,
        mode: resolveApprovalMode({
          hookMode: 'full-access',
          canopyJsonDefault: manifest.defaultMode,
          surface: 'worktree',
          defaults: {
            worktree: 'full-access',
            cowork: 'full-access',
            appAdvisor: 'full-access',
          },
        }),
      };
    } finally {
      reader.stopWatchers();
    }
  }

  const root = (): Promise<string> => Promise.resolve('/nonexistent/repo');

  it('holds Ask when the file cannot be read', async () => {
    await expect(
      startWith(root, {
        kind: 'invalid',
        path: '/nonexistent/repo/canopy.json',
        message: 'EACCES',
      }),
    ).resolves.toEqual({ status: 'unreadable', mode: 'ask' });
  });

  it('holds Ask when the repository cannot be looked up', async () => {
    await expect(
      startWith(() => Promise.reject(new Error('EIO')), { kind: 'missing' }),
    ).resolves.toEqual({ status: 'unreadable', mode: 'ask' });
  });

  it('adds no restriction when the file or the repository is absent', async () => {
    const free = { status: 'missing', mode: 'full-access' };
    await expect(startWith(root, { kind: 'missing' })).resolves.toEqual(free);
    await expect(
      startWith(() => Promise.resolve(undefined), { kind: 'missing' }),
    ).resolves.toEqual(free);
  });
});
