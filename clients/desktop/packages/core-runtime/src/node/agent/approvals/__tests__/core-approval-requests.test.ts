import {
  CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS,
  CORE_APPROVAL_PENDING_QUERY_DEFINITIONS,
  type CoreApprovalPendingEventItem,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../../runtime/errors';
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
import { ChatWaitLifecycle } from '../../waits';
import {
  APPROVAL_LEASE_ENDED_REASON,
  APPROVAL_PENDING_HELD_MAX,
  APPROVAL_PENDING_HELD_MAX_REASON,
  APPROVAL_PENDING_STOPPING_REASON,
  CoreApprovalRequests,
  cancelApprovalsOnLeaseEnd,
  createApprovalPendingHandlers,
  createDaemonApprovalPendingModule,
  leaseApprovalPort,
  leaseChatWaitPresence,
  type ApprovalClientPort,
  type ApprovalRequestHandle,
  type ApprovalResponse,
  type ApprovalRevalidation,
  type OpenApprovalRequest,
} from '..';
import { portableRulesForList } from '../approval-rules-handlers';
import {
  createApprovalRuleRevisions,
  createWorkspaceApprovalsManifestReader,
  resolveApprovalMode,
  type WorkspaceApprovalsManifestHost,
} from '../approvals-persistence';
import { registerApprovalsPersistenceWin32Suite } from './approvals-persistence-win32-suite';
import { registerClaudeWorkerSchemaConfigSuite } from './claude-worker-schema-config-suite';

const OWNER = 'session-1';
const ALLOW = { behavior: 'allow', scope: 'once' } as const;
const DENY = { behavior: 'deny', scope: 'once' } as const;
const settle = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

function manualClock(): CanopyDaemonClock & { advance(ms: number): void } {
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

interface Approvals {
  readonly leases: ReturnType<typeof createCanopyLeaseRegistry>;
  readonly clock: ReturnType<typeof manualClock>;
  readonly broker: CoreApprovalRequests<string>;
  readonly shown: string[];
  readonly takenDown: string[];
  readonly failing: Set<'accepts' | 'deliver' | 'presence' | 'withdraw'>;
  leaseId: string;
  verdict: () => Promise<ApprovalRevalidation>;
  connect(connection: string, client?: string): void;
  move(connection: string): void;
  rulesChange(): void;
  open(overrides?: Partial<OpenApprovalRequest<string>>): ApprovalRequestHandle;
  answer(
    decision?: ApprovalResponse['decision'],
    policyRevision?: number | null,
    connection?: string,
    requestId?: string,
  ): string;
}

function approvals(waitsForClient = false): Approvals {
  const clock = manualClock();
  const leases = createCanopyLeaseRegistry({}, clock);
  const shown: string[] = [];
  const takenDown: string[] = [];
  const failing: Approvals['failing'] = new Set();
  const failIf = (point: 'accepts' | 'deliver' | 'withdraw'): void => {
    if (failing.has(point)) throw new Error(`${point} failed`);
  };
  let revision = 1;
  const listeners = new Set<(revision: number) => void>();
  let requests = 0;
  let keys = 0;
  const broker = new CoreApprovalRequests<string>({
    waits: new ChatWaitLifecycle({
      presence: waitsForClient
        ? { attached: (): boolean => true }
        : leaseChatWaitPresence(leases, () => state.leaseId),
    }),
    revisions: {
      current: (): number => revision,
      subscribe: (listener) => {
        listeners.add(listener);
        return (): void => {
          listeners.delete(listener);
        };
      },
    },
    newId: (): string => `req-${(requests += 1)}`,
  });
  cancelApprovalsOnLeaseEnd(leases, broker);
  const acquire = (
    connection: string,
    clientInstanceId: string,
    previousLeaseId?: string,
  ): void => {
    state.leaseId = leases.acquire(connection, {
      clientInstanceId,
      interfaceKind: 'desktop',
      label: 'Desktop',
      interactive: true,
      foreground: true,
      renewalIntervalMs: 15_000,
      ...(previousLeaseId !== undefined && { previousLeaseId }),
      _meta: { idempotencyKey: `key-${(keys += 1)}` },
    }).leaseId;
  };
  const port = (): ApprovalClientPort<string> => {
    const leased = leaseApprovalPort<string>(leases, state.leaseId, {
      deliver: (connection, request) => {
        if (failing.has('deliver')) return false;
        shown.push(
          `${request.requestId} on ${connection} at ${request.policyRevision}`,
        );
        return true;
      },
      withdraw: (connection, requestId) => {
        failIf('withdraw');
        takenDown.push(`${requestId} on ${connection}`);
      },
    });
    const { presence } = leased;
    const accepts = leased.accepts.bind(leased);
    return Object.assign(leased, {
      accepts: (responder: unknown): boolean => {
        failIf('accepts');
        return accepts(responder);
      },
      presence: {
        ...presence,
        whenDetached: async (signal: AbortSignal): Promise<void> => {
          await presence.whenDetached(signal);
          if (failing.has('presence')) throw new Error('presence failed');
        },
      },
    });
  };
  const state: Approvals = {
    leases,
    clock,
    broker,
    shown,
    takenDown,
    failing,
    leaseId: '',
    verdict: () => Promise.resolve('prompt'),
    connect: (connection, client = 'client-1') => acquire(connection, client),
    move: (connection) => acquire(connection, 'client-1', state.leaseId),
    rulesChange: () => {
      revision += 1;
      for (const listener of listeners) listener(revision);
    },
    open: (overrides) =>
      broker.open({
        owner: OWNER,
        scope: { workspaceId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-1' },
        presentation: (requestId) => `card:${requestId}`,
        port: port(),
        timeoutMs: null,
        revalidate: () => state.verdict(),
        ...overrides,
      }),
    answer: (
      decision = ALLOW,
      policyRevision = 1,
      connection = 'conn-1',
      requestId = 'req-1',
    ) => {
      const result = broker.respond({
        requestId,
        scope: { workspaceId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-1' },
        responderId: connection,
        responder: connection,
        policyRevision,
        decision,
      });
      return result.status === 'refused' ? result.reason : result.status;
    },
  };
  acquire('conn-1', 'client-1');
  return state;
}

describe('an approval waiting for an answer', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("takes one answer, from the chat's own client and chat", async () => {
    const a = approvals();
    a.leases.acquire('conn-b', {
      clientInstanceId: 'client-2',
      interfaceKind: 'desktop',
      label: 'Desktop',
      interactive: true,
      foreground: true,
      renewalIntervalMs: 15_000,
      _meta: { idempotencyKey: 'other' },
    });
    const { settled } = a.open();
    expect(a.broker.hasPendingForOwner(OWNER)).toBe(true);
    expect(a.answer(ALLOW, 1, 'conn-b')).toBe('not_eligible');
    expect(
      a.broker.respond({
        requestId: 'req-1',
        scope: { workspaceId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-2' },
        responderId: 'conn-1',
        responder: 'conn-1',
        policyRevision: 1,
        decision: ALLOW,
      }),
    ).toEqual({ status: 'refused', reason: 'not_found' });
    expect(a.answer()).toBe('accepted');
    expect(a.answer(ALLOW, 1, 'conn-b')).toBe('already_settled');
    expect(await settled).toEqual({
      state: 'allowed',
      by: 'client',
      decision: ALLOW,
    });
    expect(a.answer()).toBe('replayed');
    expect(a.answer(DENY)).toBe('already_settled');
    expect(a.takenDown).toEqual(['req-1 on conn-1']);
    expect(approvals().answer()).toBe('not_found');
  });

  it('refuses to stop the turn after a plain denial, and repeats a denial that stopped it', async () => {
    const a = approvals();
    const stop = { ...DENY, stopTurn: true };
    const plain = a.open();
    expect(a.answer(DENY)).toBe('accepted');
    await plain.settled;
    expect(a.answer(stop)).toBe('already_settled');
    const stopped = a.open();
    const answers = [stop, stop, DENY].map((decision) =>
      a.answer(decision, 1, 'conn-1', 'req-2'),
    );
    expect(answers).toEqual(['accepted', 'replayed', 'replayed']);
    expect(await stopped.settled).toMatchObject({ decision: stop });
  });

  it.each([
    ['after a dropped connection', true],
    ['straight to a new connection', false],
  ])(
    'follows its client %s, and only the new connection may answer',
    async (_case, dropped) => {
      const a = approvals();
      const { settled } = a.open();
      if (dropped) {
        a.leases.detach('conn-1');
        await settle();
        a.clock.advance(9_000);
        expect(a.answer()).toBe('not_eligible');
      }
      a.move('conn-2');
      await settle();
      expect(a.shown).toEqual(['req-1 on conn-1 at 1', 'req-1 on conn-2 at 1']);
      expect(a.answer()).toBe('not_eligible');
      expect(a.answer(ALLOW, 1, 'conn-2')).toBe('accepted');
      expect(await settled).toMatchObject({ state: 'allowed' });
      await settle();
      expect(a.takenDown).toEqual(['req-1 on conn-1', 'req-1 on conn-2']);
    },
  );

  it.each<[string, (a: Approvals) => unknown]>([
    [
      'stays away too long',
      async (a): Promise<void> => {
        a.leases.detach('conn-1');
        await settle();
        a.clock.advance(10_000);
      },
    ],
    ['quits', (a): unknown => a.leases.release('conn-1')],
  ])('ends without permission when its client %s', async (_case, leave) => {
    const a = approvals();
    const { settled } = a.open();
    await leave(a);
    expect(await settled).toEqual({
      state: 'cancelled',
      reason: APPROVAL_LEASE_ENDED_REASON,
    });
    await settle();
    expect(a.takenDown).toEqual(['req-1 on conn-1']);
  });

  it('fails at once when no client is connected to show it', async () => {
    const a = approvals();
    a.leases.detach('conn-1');
    expect(await a.open().settled).toEqual({
      state: 'failed',
      reason: 'no_client',
    });
    expect(a.shown).toEqual([]);
  });

  it('refuses an allow given under older rules, and accepts a deny at any time', async () => {
    const a = approvals();
    const { settled } = a.open();
    expect(a.answer(ALLOW, 0)).toBe('stale_revision');
    expect(a.shown).toHaveLength(2);
    expect(a.answer(DENY, null)).toBe('accepted');
    expect(await settled).toEqual({
      state: 'denied',
      by: 'client',
      decision: DENY,
    });
  });

  it.each<[string, () => Promise<ApprovalRevalidation>, string]>([
    [
      'now deny it',
      (): Promise<ApprovalRevalidation> => Promise.resolve('deny'),
      'policy_denied',
    ],
    [
      'cannot be read',
      (): Promise<never> => Promise.reject(new Error('unreadable')),
      'revalidation_failed',
    ],
  ])(
    'is denied when the rules change and %s',
    async (_case, verdict, reason) => {
      const a = approvals();
      a.verdict = verdict;
      const { settled } = a.open();
      a.rulesChange();
      expect(await settled).toEqual({ state: 'denied', by: 'policy', reason });
      await settle();
      expect(a.takenDown).toEqual(['req-1 on conn-1']);
    },
  );

  it.each(['prompt', 'allow'] as const)(
    'still needs a person when the rules change to %s, on the card for the new rules',
    async (verdict) => {
      const a = approvals();
      let finish: (verdict: ApprovalRevalidation) => void = () => undefined;
      a.verdict = (): Promise<ApprovalRevalidation> =>
        new Promise((resolve) => {
          finish = resolve;
        });
      const { settled } = a.open();
      a.rulesChange();
      expect(a.answer(ALLOW, 2)).toBe('revalidating');
      a.move('conn-2');
      await settle();
      finish(verdict);
      await settle();
      expect(a.shown).toEqual(['req-1 on conn-1 at 1', 'req-1 on conn-2 at 2']);
      expect(a.answer(ALLOW, 2, 'conn-1')).toBe('not_eligible');
      expect(a.answer(ALLOW, 1, 'conn-2')).toBe('stale_revision');
      expect(a.answer(ALLOW, 2, 'conn-2')).toBe('accepted');
      expect(await settled).toMatchObject({ state: 'allowed', by: 'client' });
    },
  );

  it('can be denied while the rules are being checked', async () => {
    const a = approvals();
    a.verdict = (): Promise<ApprovalRevalidation> =>
      new Promise(() => undefined);
    const { settled } = a.open();
    a.rulesChange();
    expect(a.answer(DENY)).toBe('accepted');
    expect(await settled).toMatchObject({ state: 'denied', by: 'client' });
  });

  it('cannot be allowed until its card was really shown', async () => {
    const a = approvals(true);
    a.failing.add('deliver');
    const { settled } = a.open();
    expect(a.answer()).toBe('not_delivered');
    expect(a.broker.pending()).toMatchObject([{ phase: 'waiting' }]);
    a.failing.delete('deliver');
    expect(a.answer()).toBe('not_delivered');
    expect(a.shown).toHaveLength(1);
    expect(a.broker.pending()).toMatchObject([{ phase: 'delivered' }]);
    a.leases.detach('conn-1');
    await settle();
    a.failing.add('deliver');
    a.move('conn-1');
    await settle();
    expect(a.answer()).toBe('not_delivered');
    a.failing.delete('deliver');
    expect(a.answer()).toBe('not_delivered');
    expect(a.answer()).toBe('accepted');
    expect(await settled).toMatchObject({ state: 'allowed' });
  });

  it('cannot be allowed once its client can no longer be followed', async () => {
    const a = approvals();
    const { settled } = a.open();
    a.failing.add('presence');
    a.move('conn-2');
    await settle();
    expect(a.answer(ALLOW, 1, 'conn-2')).toBe('not_delivered');
    expect(a.answer(DENY, 1, 'conn-2')).toBe('accepted');
    expect(await settled).toMatchObject({ state: 'denied' });
  });

  it('expires after its time limit, and never without one', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    const a = approvals();
    const timed = a.open({ timeoutMs: 5_000 });
    a.open();
    jest.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(await timed.settled).toEqual({ state: 'expired' });
    await settle();
    expect(a.takenDown).toEqual(['req-1 on conn-1']);
    expect(a.broker.pending()).toMatchObject([{ requestId: 'req-2' }]);
  });

  it('ends without permission when its turn, session or daemon ends', async () => {
    const a = approvals();
    const [turn, session, daemon] = [
      a.open(),
      a.open(),
      a.open({ owner: 'session-2' }),
    ];
    expect(a.broker.cancel('someone-else', 'turn_cancelled')).toBe(false);
    a.failing.add('withdraw');
    expect(a.broker.cancel('req-1', 'turn_cancelled')).toBe(true);
    await settle();
    a.failing.clear();
    expect(a.broker.cancelForOwner(OWNER, 'session_destroyed')).toBe(1);
    a.broker.dispose();
    for (const [handle, reason] of [
      [turn, 'turn_cancelled'],
      [session, 'session_destroyed'],
      [daemon, 'broker_disposed'],
      [a.open(), 'broker_disposed'],
    ] as const)
      expect(await handle.settled).toEqual({ state: 'cancelled', reason });
    await settle();
    expect(a.takenDown).toEqual(['req-2 on conn-1', 'req-3 on conn-1']);
  });

  it('is never allowed by an error', async () => {
    const a = approvals();
    a.failing.add('accepts');
    a.open();
    expect(a.answer()).toBe('not_eligible');
    expect(a.broker.pending()).toHaveLength(1);
    const { settled } = a.open({
      presentation: () => {
        throw new Error('no card');
      },
    });
    expect(await settled).toEqual({
      state: 'failed',
      reason: 'presentation_failed',
    });
  });

  it('can be released by the app for its own session only', async () => {
    const a = approvals();
    const { settled } = a.open();
    expect(a.broker.resolveFromHost('req-1', 'session-2', ALLOW)).toBe(false);
    expect(a.broker.resolveFromHost('req-1', OWNER, ALLOW)).toBe(true);
    expect(await settled).toEqual({
      state: 'allowed',
      by: 'host',
      decision: ALLOW,
    });
    await settle();
    expect(a.takenDown).toEqual([]);
  });
});

describe('approvals over the daemon connection', () => {
  const CHAT = { projectId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-1' };
  const PRESENTATION = {
    provider: 'claude',
    title: 'Run ls',
    details: { kind: 'tool', toolName: 'Bash' },
    ...CHAT,
  };
  const DENIED = { state: 'denied', by: 'policy', reason: 'policy_denied' };

  const LIST =
    CORE_APPROVAL_PENDING_QUERY_DEFINITIONS['core.approval.pending.list'];

  function daemon(
    options?: Parameters<typeof createDaemonApprovalPendingModule>[0],
  ): {
    call(name: string, params: object, signal?: AbortSignal): Promise<unknown>;
    open(requestId: string, extra?: object): Promise<unknown>;
    respond(
      requestId: string,
      policyRevision: number,
      decision?: object,
      idempotencyKey?: string,
    ): Promise<unknown>;
    pending(query?: object): Promise<string[]>;
    shown(requestId: string): number[];
    readonly events: CoreApprovalPendingEventItem[];
    stopListening(): Promise<void>;
    listen(asks: object): Promise<unknown[]>;
    cards(asks: object): Promise<unknown[]>;
  } {
    const { handlers, schemaRevisions } =
      createDaemonApprovalPendingModule(options);
    expect(schemaRevisions).toEqual({
      'core.approval.pending.events': 2,
      'core.approval.pending.list': 3,
      'core.approval.pending.open': 3,
    });
    const definitions: Readonly<
      Record<string, { params: { parse(value: unknown): unknown } }>
    > = CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS;
    const context = (
      signal = new AbortController().signal,
    ): Parameters<NonNullable<(typeof handlers.instructions)[string]>>[1] => ({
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
    const events: CoreApprovalPendingEventItem[] = [];
    const listenTo = (
      asks: object,
      seen: (item: CoreApprovalPendingEventItem) => unknown,
    ): ReturnType<NonNullable<(typeof handlers.streams)[string]>> | undefined =>
      handlers.streams['core.approval.pending.events']?.(
        { ...CHAT, cursor: null, ...asks },
        context(),
        {
          emit: (item: CoreApprovalPendingEventItem) => {
            seen(item);
            return null;
          },
          emitAt: () => null,
          end: () => undefined,
          endAt: () => undefined,
        },
      );
    const listening = listenTo({}, (item) => events.push(item));
    const listed = async (
      query?: object,
    ): Promise<ReturnType<typeof LIST.result.parse>['pending']> =>
      LIST.result.parse(
        await handlers.queries['core.approval.pending.list']?.(
          LIST.params.parse({ ...CHAT, chatId: null, ...query }),
          context(),
        ),
      ).pending;
    const call = async (
      name: string,
      params: object,
      signal?: AbortSignal,
    ): Promise<unknown> => {
      const operation = `core.approval.pending.${name}`;
      const parsed = definitions[operation]?.params.parse(params);
      return await handlers.instructions[operation]?.(parsed, context(signal));
    };
    let answers = 0;
    return {
      events,
      call,
      open: (requestId, extra) =>
        call('open', {
          requestId,
          presentation: PRESENTATION,
          sessionKey: OWNER,
          timeoutMs: null,
          ...extra,
        }),
      respond: (
        requestId,
        policyRevision,
        decision = ALLOW,
        idempotencyKey = `answer-${(answers += 1)}`,
      ) =>
        call('respond', {
          requestId,
          ...CHAT,
          decision,
          policyRevision,
          _meta: { idempotencyKey },
        }),
      pending: async (query) =>
        (await listed(query)).map(({ requestId }) => requestId),
      cards: async (asks) =>
        (await listed(asks)).map(({ presentation }) => presentation.details),
      listen: async (asks) => {
        const cards: unknown[] = [];
        await listenTo(asks, (item) => {
          if (item.kind === 'deliver') cards.push(item.presentation.details);
        });
        return cards;
      },
      shown: (requestId) =>
        events.flatMap((event) =>
          event.kind === 'deliver' && event.requestId === requestId
            ? [event.policyRevision]
            : [],
        ),
      stopListening: async () => {
        (await listening)?.();
      },
    };
  }
  const EVENTS = { delivery: 'events' };

  it.each([
    ['deny', 'policy_denied'],
    ['failed', 'revalidation_failed'],
  ])(
    'denies a request whose rules check says %s, whether it opened before or after',
    async (result, reason) => {
      const d = daemon();
      const before = d.open('before');
      const other = d.open('other');
      await settle();
      const verdicts = ['before', 'after'].map((requestId) => ({
        requestId,
        result,
      }));
      await d.call('revise', { verdicts, authorityRevision: 2 });
      const denied = { state: 'denied', by: 'policy', reason };
      expect(await before).toEqual(denied);
      expect(await d.open('after', EVENTS)).toEqual(denied);
      for (const requestId of ['before', 'after'])
        expect(await d.respond(requestId, 1)).toEqual({ settled: false });
      expect(d.shown('after')).toEqual([]);
      expect(await d.pending()).toEqual(['other']);
      expect(d.shown('other')).toEqual([0, 1]);
      expect(await d.respond('other', 0)).toEqual({ settled: false });
      const decision = {
        behavior: 'allow',
        scope: 'session',
        target: { kind: 'command', pattern: 'ls' },
      };
      expect(await d.respond('other', 1, decision)).toEqual({ settled: true });
      expect(await other).toEqual({
        state: 'allowed',
        by: 'client',
        secret: null,
        decision,
      });
    },
  );

  it('refuses a release the app decided under older rules or for another session', async () => {
    const d = daemon();
    const settled = d.open('req');
    await d.call('revise', { authorityRevision: 7 });
    await settle();
    for (const [authorityRevision, sessionKey, released] of [
      [6, OWNER, false],
      [7, 'another-session', false],
      [7, OWNER, true],
    ] as const)
      expect(
        await d.call('hostRelease', {
          requestId: 'req',
          sessionKey,
          decision: ALLOW,
          authorityRevision,
        }),
      ).toEqual({ settled: released });
    expect(await settled).toMatchObject({ state: 'allowed', by: 'host' });
  });

  it('reports an answer to a listening app, and ends requests nobody listens for', async () => {
    const d = daemon();
    expect(await d.open('req', EVENTS)).toEqual({ state: 'open' });
    expect(await d.respond('req', 0)).toEqual({ settled: true });
    await settle();
    expect(d.events.at(-1)).toMatchObject({
      kind: 'settled',
      requestId: 'req',
      settlement: { state: 'allowed', by: 'client' },
    });
    expect(
      await d.call('cancel', { requestId: 'req', reason: 'too late' }),
    ).toEqual({ cancelled: false });
    await d.open('orphan', EVENTS);
    expect(await d.pending()).toEqual(['orphan']);
    await d.stopListening();
    await settle();
    expect(await d.pending()).toEqual([]);
  });

  it('repeats the result of a repeated answer, and refuses its key for a different one', async () => {
    const d = daemon();
    const settled = d.open('req');
    await settle();
    for (let answers = 0; answers < 2; answers += 1)
      expect(await d.respond('req', 0, ALLOW, 'key')).toEqual({
        settled: true,
      });
    const conflict = await d
      .respond('req', 0, DENY, 'key')
      .catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(CanopyOperationError);
    expect(conflict).toMatchObject({ payload: { kind: 'conflict' } });
    expect(await d.respond('req', 0, DENY)).toEqual({ settled: false });
    expect(await settled).toMatchObject({ state: 'allowed' });
  });

  it('lists the open requests of every project at once, for a phone without those of a workflow', async () => {
    const d = daemon({ holdsWithoutClient: () => true });
    const ending = new AbortController();
    const everywhere = { projectId: null, worktreeId: null };
    const settled = Object.entries({
      here: {},
      elsewhere: { projectId: 'ws-2', worktreeId: 'wt-2' },
      workflow: { worktreeId: 'WF-0f8a3c1e-5b2d-4e6f-9a7b-1c2d3e4f5a6b' },
      archived: { worktreeId: 'wf-legacy-quarantine-v1' },
    }).map(([requestId, scope]) =>
      d.call(
        'open',
        {
          requestId,
          presentation: { ...PRESENTATION, ...scope },
          sessionKey: OWNER,
          timeoutMs: 60_000,
        },
        ending.signal,
      ),
    );
    try {
      await settle();
      expect(await d.pending(everywhere)).toEqual([
        'here',
        'elsewhere',
        'workflow',
        'archived',
      ]);
      expect(await d.pending({ ...everywhere, forPairedDevice: true })).toEqual(
        ['here', 'elsewhere'],
      );
      expect(await d.pending()).toEqual(['here']);
      for (const half of ['projectId', 'worktreeId'])
        await expect(d.pending({ [half]: null })).rejects.toThrow();
      await expect(
        d.pending({ ...everywhere, chatId: CHAT.chatId }),
      ).rejects.toThrow();
    } finally {
      ending.abort();
      await Promise.all(settled);
    }
  });

  it('takes a secret only through its own card, never a plain allow', async () => {
    const d = daemon();
    const secretInput = {
      kind: 'secret-input',
      bindingId: 'binding-1',
      label: 'API key',
    };
    const settled = d.open('req', {
      presentation: { ...PRESENTATION, secretInput },
    });
    await settle();
    expect(
      await d.call('hostRelease', {
        requestId: 'req',
        sessionKey: OWNER,
        decision: ALLOW,
      }),
    ).toEqual({ settled: false });
    expect(await d.respond('req', 0)).toEqual({ settled: false });
    await d.call('revise', {});
    await settle();
    for (const [policyRevision, bindingId, taken] of [
      [0, 'binding-1', false],
      [null, 'binding-1', false],
      [1, 'binding-2', false],
      [1, 'binding-1', true],
    ] as const)
      expect(
        await d.call('secretInput', {
          requestId: 'req',
          bindingId,
          ...CHAT,
          secret: 'sk-test',
          policyRevision,
        }),
      ).toEqual({ settled: taken });
    expect(await settled).toMatchObject({
      state: 'allowed',
      by: 'client',
      secret: 'sk-test',
    });
  });

  it('keeps a cancel or a denial that arrives before its request, for a minute and through a flood of others', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      const d = daemon();
      const cancel = (requestId: string): Promise<unknown> =>
        d.call('cancel', { requestId, reason: 'turn_cancelled' });
      expect(await cancel('early')).toEqual({ cancelled: false });
      expect(await d.open('early', EVENTS)).toEqual({
        state: 'cancelled',
        reason: 'turn_cancelled',
      });
      expect(d.shown('early')).toEqual([]);
      await d.call('revise', {
        verdicts: [{ requestId: 'denied', result: 'deny' }],
      });
      for (let index = 0; index < 1_100; index += 1)
        await cancel(`noise-${index}`);
      expect(await d.open('denied', EVENTS)).toEqual(DENIED);
      await cancel('late');
      jest.advanceTimersByTime(61_000);
      expect(await d.open('late', EVENTS)).toEqual({ state: 'open' });
      expect(
        await d.call(
          'open',
          {
            requestId: 'gone',
            presentation: PRESENTATION,
            sessionKey: OWNER,
            timeoutMs: null,
            ...EVENTS,
          },
          AbortSignal.abort(),
        ),
      ).toEqual({ state: 'cancelled', reason: 'host_disconnected' });
      expect(await d.pending()).toEqual(['late']);
      expect(await cancel('late')).toEqual({ cancelled: true });
    } finally {
      jest.useRealTimers();
    }
  });

  it('never sends a path on this computer to a client', () => {
    const accepts = (details: object): boolean =>
      CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS[
        'core.approval.pending.open'
      ].params.safeParse({
        requestId: 'req',
        sessionKey: OWNER,
        timeoutMs: null,
        presentation: { ...PRESENTATION, details },
      }).success;
    const secret = {
      kind: 'agent-secret-use',
      tool: 'RunWithSecrets',
      secretNames: ['API_KEY'],
    };
    for (const details of [
      { kind: 'command', command: 'ls', cwd: '/tmp' },
      { kind: 'file-write', path: '/tmp/a.ts', displayPath: 'a' },
      { kind: 'tool', toolName: 'Read', path: '/tmp/a.ts' },
      { ...secret, cwd: '/tmp' },
      { ...secret, tool: 'WriteSecretsFile', path: '/tmp/.env' },
    ])
      expect(accepts(details)).toBe(false);
    expect(accepts({ ...secret, command: 'echo ok' })).toBe(true);
    for (const field of ['displayPath', 'displayFolder'])
      expect(
        ['config/.env.local', '/tmp/.env', 'C:/tmp/.env', '../.env'].filter(
          (path) =>
            accepts({ ...secret, tool: 'WriteSecretsFile', [field]: path }),
        ),
      ).toEqual(['config/.env.local']);
  });

  it('names the file a secret goes to only to an app that can read that', async () => {
    const d = daemon();
    const older = {
      kind: 'agent-secret-use',
      tool: 'WriteSecretsFile',
      secretNames: ['API_KEY'],
    };
    const newer = { ...older, displayPath: 'config/.env.local' };
    const early = [await d.listen({}), await d.listen({ secretPlaces: true })];
    const settled = d.open('req', {
      presentation: { ...PRESENTATION, details: newer },
    });
    await settle();
    const late = [await d.listen({}), await d.listen({ secretPlaces: true })];
    for (const cards of [
      early,
      late,
      [await d.cards({}), await d.cards({ secretPlaces: true })],
    ])
      expect(cards).toEqual([[older], [newer]]);
    expect(await d.respond('req', 0)).toEqual({ settled: true });
    await settled;
  });
});

describe('approvals that wait for an app to connect', () => {
  const CORE = 'core-turns';
  const CHAT = { projectId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-1' };
  const LIST =
    CORE_APPROVAL_PENDING_QUERY_DEFINITIONS['core.approval.pending.list'];
  const YES = { settled: true };
  const NO = { settled: false };

  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  async function stateOf(settled: Promise<unknown>): Promise<unknown> {
    let state: unknown = 'open';
    void settled.then((value) => {
      state = value;
    });
    await jest.advanceTimersByTimeAsync(60);
    return state;
  }

  function core(): {
    stopping: AbortController;
    open(
      requestId: string,
      options?: { chatId?: string; signal?: AbortSignal },
    ): Promise<unknown>;
    connect(
      client: string,
      chatId?: string,
    ): Promise<{ shown: string[]; leave(): void }>;
    answer(requestId: string, client: string, decision?: object): unknown;
    pending(): string[];
  } {
    const stopping = new AbortController();
    const handlers = createApprovalPendingHandlers({
      holdsWithoutClient: ({ clientInstanceId }) => clientInstanceId === CORE,
      stopping: stopping.signal,
    });
    const context = (
      clientInstanceId: string,
      signal = new AbortController().signal,
    ): Parameters<
      (typeof handlers.queries)['core.approval.pending.list']
    >[1] => ({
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
    let answers = 0;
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
        const leave = await handlers.streams['core.approval.pending.events'](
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
        return { shown, leave: () => leave?.() };
      },
      answer: (requestId, client, decision = ALLOW) =>
        handlers.instructions['core.approval.pending.respond'](
          CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS[
            'core.approval.pending.respond'
          ].params.parse({
            requestId,
            ...CHAT,
            decision,
            policyRevision: 0,
            _meta: { idempotencyKey: `answer-${(answers += 1)}` },
          }),
          context(client),
        ),
      pending: () =>
        LIST.result
          .parse(
            handlers.queries['core.approval.pending.list'](
              { ...CHAT, chatId: null },
              context('reader'),
            ),
          )
          .pending.map(({ requestId }) => requestId),
    };
  }

  it('waits with no app, then through a change of app, and counts one answer from the app that shows it', async () => {
    const c = core();
    const held = c.open('held');
    await jest.advanceTimersByTimeAsync(60_000);
    expect(await stateOf(held)).toBe('open');
    expect(c.pending()).toEqual(['held']);
    expect(c.answer('held', 'first')).toEqual(NO);

    const first = await c.connect('first');
    expect(first.shown).toEqual(['held']);
    first.leave();
    expect(await stateOf(held)).toBe('open');
    expect(c.answer('held', 'first')).toEqual(NO);

    const second = await c.connect('second');
    expect(second.shown).toEqual(['held']);
    const other = c.open('other');
    expect(await stateOf(held)).toBe('open');
    expect(c.answer('held', 'second', DENY)).toEqual(YES);
    expect(c.answer('held', 'first')).toEqual(NO);
    expect(c.answer('held', 'second')).toEqual(NO);
    expect(await stateOf(held)).toMatchObject({ state: 'denied' });
    expect(await stateOf(other)).toBe('open');
    expect(c.pending()).toEqual(['other']);
    expect(c.answer('other', 'second')).toEqual(YES);
    expect(await stateOf(other)).toMatchObject({
      state: 'allowed',
      by: 'client',
    });
  });

  it('is withdrawn when its turn stops, so a later app neither sees nor answers it', async () => {
    const c = core();
    const turn = new AbortController();
    const held = c.open('held', { signal: turn.signal });
    expect(await stateOf(held)).toBe('open');
    turn.abort();
    expect(await stateOf(held)).toEqual({
      state: 'cancelled',
      reason: 'host_disconnected',
    });
    const app = await c.connect('app');
    expect(app.shown).toEqual([]);
    expect(c.answer('held', 'app')).toEqual(NO);
  });

  it('ends with the daemon, held or shown, and none opens after that', async () => {
    const c = core();
    const app = await c.connect('app', 'chat-shown');
    const held = c.open('held');
    const shown = c.open('shown', { chatId: 'chat-shown' });
    expect(app.shown).toEqual(['shown']);
    c.stopping.abort();
    for (const request of [held, shown, c.open('late')])
      expect(await stateOf(request)).toEqual({
        state: 'cancelled',
        reason: APPROVAL_PENDING_STOPPING_REASON,
      });
    expect(c.pending()).toEqual([]);
  });

  it('is denied once too many wait, except where an app is connected', async () => {
    const c = core();
    const turn = new AbortController();
    const first = c.open('held-0', { signal: turn.signal });
    for (let index = 1; index < APPROVAL_PENDING_HELD_MAX; index += 1)
      void c.open(`held-${index}`);
    expect(await stateOf(c.open('over'))).toEqual({
      state: 'failed',
      reason: APPROVAL_PENDING_HELD_MAX_REASON,
    });
    expect(c.pending()).toHaveLength(256);
    const app = await c.connect('app', 'chat-shown');
    expect(await stateOf(c.open('shown', { chatId: 'chat-shown' }))).toBe(
      'open',
    );
    expect(app.shown).toEqual(['shown']);
    turn.abort();
    expect(await stateOf(first)).toMatchObject({ state: 'cancelled' });
    expect(await stateOf(c.open('next'))).toBe('open');
    c.stopping.abort();
  });

  it('never keeps an unattended worker waiting: a check whose app leaves is denied, and no later app is asked', async () => {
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
    const decide = (): Promise<unknown> =>
      worker.decide({ toolName: 'Bash', toolInput: { command: 'ls' } });
    const denied = {
      decision: 'deny',
      message: APPROVAL_UNAVAILABLE_MESSAGE,
      reason: APPROVAL_UNAVAILABLE_REASON,
    };
    const check = decide();
    expect(await stateOf(check)).toBe('open');
    leave();
    expect(await stateOf(check)).toEqual(denied);
    expect(await stateOf(decide())).toEqual(denied);
    const later = jest.fn();
    broker.subscribe(later, () => undefined);
    expect(await stateOf(decide())).toEqual(denied);
    expect(later).not.toHaveBeenCalled();
    expect(asked).toEqual([
      'claudeWorker.approval.open',
      'claudeWorker.approval.check',
    ]);
    port.close();
    broker.close();
  });
});

registerApprovalsPersistenceWin32Suite();
registerClaudeWorkerSchemaConfigSuite();

describe('saved approval rules', () => {
  it('lists a rule too long to show in full, so it can still be removed', () => {
    const saved = {
      createdAt: '2026-12-19T00:00:00.000Z',
      origin: 'settings',
    } as const;
    expect(
      portableRulesForList([
        {
          ...saved,
          id: 'oversized',
          behavior: 'allow',
          target: { kind: 'command', pattern: 'x'.repeat(16_385) },
        },
        {
          ...saved,
          id: 'kept',
          behavior: 'deny',
          target: { kind: 'command', pattern: 'rm -rf *' },
        },
      ]),
    ).toMatchObject([
      {
        id: 'oversized',
        target: { kind: 'command', pattern: `${'x'.repeat(16_383)}\u2026` },
      },
      { id: 'kept' },
    ]);
  });

  type Verdict = Awaited<
    ReturnType<WorkspaceApprovalsManifestHost['canopyJson']['read']>
  >;
  const root = (): Promise<string> => Promise.resolve('/nonexistent/repo');
  const unreadable: Verdict = {
    kind: 'invalid',
    path: '/nonexistent/repo/canopy.json',
    message: 'EACCES',
  };
  it.each<[string, string, () => Promise<string | undefined>, Verdict, string]>(
    [
      ['asks', 'the file cannot be read', root, unreadable, 'ask'],
      [
        'asks',
        'the repository cannot be found',
        (): Promise<never> => Promise.reject(new Error('EIO')),
        { kind: 'missing' },
        'ask',
      ],
      [
        'adds nothing',
        'there is no file',
        root,
        { kind: 'missing' },
        'full-access',
      ],
      [
        'adds nothing',
        'there is no repository',
        (): Promise<undefined> => Promise.resolve(undefined),
        { kind: 'missing' },
        'full-access',
      ],
    ],
  )(
    "%s before each action under a repository's approval rules when %s",
    async (_what, _when, resolveRepoRoot, verdict, mode) => {
      const reader = createWorkspaceApprovalsManifestReader({
        resolveRepoRoot,
        canopyJson: {
          candidates: () => [],
          read: () => Promise.resolve(verdict),
        },
        revisions: createApprovalRuleRevisions(),
      });
      try {
        const manifest = await reader.readWorkspaceApprovalsManifest('ws-1');
        expect(manifest.status).toBe(mode === 'ask' ? 'unreadable' : 'missing');
        expect(
          resolveApprovalMode({
            hookMode: 'full-access',
            canopyJsonDefault: manifest.defaultMode,
            surface: 'worktree',
            defaults: {
              worktree: 'full-access',
              cowork: 'full-access',
              appAdvisor: 'full-access',
            },
          }),
        ).toBe(mode);
      } finally {
        reader.stopWatchers();
      }
    },
  );
});
