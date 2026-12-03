import type { ConversationHostIdentity } from '@canopy/app-core/conversation';
import type { CloudChatSession } from '@canopy/app-state/core-cowork';
import type {
  ConversationV2CacheRecord,
  ConversationV2Persistence,
} from '@/lib/cloud-client/persistence/conversation-v2-persistence';
import { createConversationHostBindingResource } from '@/lib/cloud-client/session-v2/host-binding';
import type { ConversationQueueRoute } from '@/lib/cloud-client/session-v2/store';
import {
  createConversationV2QueueCommands,
  executionStateOfView,
  queueCommandStateOf,
} from '@/components/chat/conversation-v2-host-commands';
import { CloudRequestError } from '@/components/chat/cloud-request-error';
import {
  awaitListedRevision,
  settleListingWaiters,
  type ListingWaiter,
} from '@/components/chat/listing-waiters';
import {
  ConversationTransportError,
  type ConversationBinding,
  type ConversationStreamSink,
} from '@/lib/cloud-client/transport/conversation-v2-transport-contract';
import {
  createConversationV2Transport,
  type ConversationV2Transport,
} from '@/lib/cloud-client/transport/conversation-v2-transport';

// CAN-6509 S5b2: with canopy-web-core-client on, an open cloud chat's store
// binds the Core session its web core thread names, with no REST discovery
// and no REST stream: it still reads core snapshots, and a runtime change
// the thread reports re-reads one, as the stream would have updated it.
// Sends, the outbox and queue commands are unchanged, and REST POSTs still
// pass the transport's binding fence. CAN-7248: a chat bound over REST while
// its thread is to come never opens the REST stream, however long the
// thread's read takes or fails; the thread takes it over once it names it.

const CHAT = 'chat-1';
const IDENTITY: ConversationHostIdentity = {
  accountKey: 'account-1',
  authGeneration: 'generation-1',
  localChatId: `cloud:${CHAT}`,
  externalChatId: CHAT,
  workspaceLocalId: 'cloud:ws:ws-1',
  worktreeLocalId: 'cloud:task:chat-1',
};

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 0));
};

function receipt(binding: ConversationBinding, clientRequestId: string) {
  return {
    binding,
    value: {
      protocolVersion: 2 as const,
      sessionId: binding.sessionId,
      acceptedStateVersion: '2',
      replayed: false,
      turn: { turnId: 'turn-1', clientRequestId, userMessageId: 'message-1' },
      message: { id: 'message-1', clientRequestId, role: 'USER' as const },
    },
  };
}

/** A durable store: Jest has no IndexedDB, and the store posts only what is durable. */
function memoryPersistence(
  activation: () => Promise<void> = async () => undefined,
  hydration: () => Promise<void> = async () => undefined,
): ConversationV2Persistence {
  const records = new Map<string, ConversationV2CacheRecord>();
  return {
    get: async (_accountKey, _authGeneration, chatId) => {
      await hydration();
      return structuredClone(records.get(chatId) ?? null);
    },
    put: async (record) => {
      records.set(record.chatId, structuredClone(record));
      return structuredClone(record);
    },
    activateAccountGeneration: () => activation(),
    uncached: () => false,
    revokeAccount: async () => undefined,
    close: () => undefined,
  };
}

/** The chat as Core answers it: REST discovery's session and the snapshot's state. */
interface CoreChat {
  sessionId: string;
  sessionStatus: string;
  turns: readonly unknown[];
  activeExecution: unknown;
  capabilities: Record<string, unknown>;
  /** The next read answers only once this settles, with the state it was asked in. */
  gate: Promise<void> | null;
  /** The next read fails. */
  failNext: boolean;
  /** The next read fails with this error. */
  failWith: Error | null;
  /** Paused wake turns and background work, when the read reports them. */
  wakeParked?: unknown;
  backgroundWork?: unknown;
}

const snapshotOf = (
  sessionId: string,
  core: CoreChat,
  stateVersion: number,
) => ({
  protocolVersion: 2,
  sessionId,
  sessionStatus: core.sessionStatus,
  stateVersion: String(stateVersion),
  streamResume: 'resume-1',
  eventAfter: '0',
  messages: [],
  turns: core.turns,
  pendingTurnCount: 0,
  hasMoreHistory: false,
  historyCursor: null,
  activeExecution: core.activeExecution,
  capabilities: core.capabilities,
  ...(core.wakeParked === undefined ? {} : { wakeParked: core.wakeParked }),
  ...(core.backgroundWork === undefined
    ? {}
    : { backgroundWork: core.backgroundWork }),
});

const resources: { dispose(): void }[] = [];
afterEach(() => {
  for (const resource of resources.splice(0)) resource.dispose();
});

interface HarnessOptions {
  /** Each activation waits on this, when given. */
  readonly activation?: () => Promise<void>;
  /** Each outbox read waits on this, when given. */
  readonly hydration?: () => Promise<void>;
  /** Replaces the page's continuation (which rediscovers at once). */
  readonly continueSession?: (sourceSessionId: string) => Promise<void>;
  /** A shared chat's recipient: a not-found revokes it (CAN-6924). */
  readonly recipient?: boolean;
  /** The page's answer: does its refreshed listing still share the chat? */
  readonly recheckShare?: () => Promise<boolean>;
}

function harness(options: HarnessOptions = {}) {
  const calls: string[] = [];
  const core: CoreChat = {
    sessionId: 'session-1',
    sessionStatus: 'OPEN',
    turns: [],
    activeExecution: null,
    capabilities: {},
    gate: null,
    failNext: false,
    failWith: null,
  };
  let generation = 0;
  /** Each read is a later state, as Core's is once anything changed. */
  let stateVersion = 0;
  let sessionListener: ((session: CloudChatSession | null) => void) | null =
    null;
  let notFoundListener: ((scope: string, thread: object) => void) | null = null;
  /** The chat's current web core thread, as the registry holds it. */
  let thread: object = {};
  const revoke = jest.fn();
  const rebind = jest.fn((refused: object): object | null =>
    refused === thread ? (thread = {}) : null,
  );
  const pendingSends: (() => void)[] = [];
  const sends: string[] = [];
  const sendInputs: { readonly deliveryRetry?: boolean }[] = [];
  /** The web core's answers to the next sends, before any is accepted. */
  const refusals: Error[] = [];
  const restCommands: unknown[] = [];
  const bind = (sessionId: string): ConversationBinding => ({
    chatId: CHAT,
    sessionId,
    protocolVersion: 2,
    adapter: 'conversation-v2',
    bindingGeneration: ++generation,
  });
  const transport = {
    discover: async (
      _chatId: string,
      beforeBind?: (metadata: {
        sessionId: string;
        protocolVersion: 2;
      }) => Promise<void>,
    ) => {
      calls.push(`discover ${core.sessionId}`);
      const { sessionId } = core;
      await beforeBind?.({ sessionId, protocolVersion: 2 });
      return bind(sessionId);
    },
    adopt: (_chatId: string, metadata: { sessionId: string }) => {
      calls.push(`adopt ${metadata.sessionId}`);
      return bind(metadata.sessionId);
    },
    snapshot: async (_chatId: string, binding: ConversationBinding) => {
      calls.push('snapshot');
      const value = snapshotOf(binding.sessionId, core, ++stateVersion);
      const { gate, failNext, failWith } = core;
      core.gate = null;
      core.failNext = false;
      core.failWith = null;
      if (failWith !== null) throw failWith;
      if (failNext) throw new Error('Snapshot read failed');
      if (gate !== null) await gate;
      return { binding, value };
    },
    attach: (
      _chatId: string,
      _binding: ConversationBinding,
      _resume: string,
      sink: ConversationStreamSink,
    ) => {
      calls.push('attach');
      sink.onOpenChange?.(true);
      return () => {
        calls.push('attach closed');
      };
    },
    send: async () => {
      calls.push('rest send');
      throw new Error('REST send is not expected');
    },
    command: async (
      _chatId: string,
      binding: ConversationBinding,
      turnId: string,
      operation: string,
      input: { readonly interruptTurnId?: string },
    ) => {
      restCommands.push({
        turnId,
        operation,
        interruptTurnId: input.interruptTurnId,
      });
      return { binding, value: {} };
    },
    invalidate: () => undefined,
  };
  const queueRoute: ConversationQueueRoute = {
    send: ({ binding, input }) => {
      sends.push(input.clientRequestId);
      sendInputs.push(input);
      const refusal = refusals.shift();
      if (refusal !== undefined) return Promise.reject(refusal);
      return new Promise((resolve) => {
        pendingSends.push(() =>
          resolve(receipt(binding, input.clientRequestId)),
        );
      });
    },
    command: () => null,
    editHold: () => null,
    releaseHold: () => null,
  };
  const continued: string[] = [];
  const resource = createConversationHostBindingResource({
    identity: IDENTITY,
    persistence: memoryPersistence(options.activation, options.hydration),
    legacyAdapter: () => {
      throw new Error('No v1 chat here');
    },
    // The fake implements what an open, a send and a move use.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    createTransport: () => transport as unknown as ConversationV2Transport,
    queueRoute,
    ...(options.recipient === true ? { notFoundMeansRevoked: true } : {}),
    ...(options.recheckShare === undefined
      ? {}
      : { recheckShare: options.recheckShare }),
    // As the page does: Core continues the chat on a new session, then the
    // binding rediscovers it.
    continueSession: async (sourceSessionId) => {
      continued.push(sourceSessionId);
      if (options.continueSession !== undefined)
        return options.continueSession(sourceSessionId);
      core.sessionId = `continued-${sourceSessionId}`;
      core.sessionStatus = 'OPEN';
      await resource.rediscover();
    },
    webCoreSession: {
      observe: (listener) => {
        sessionListener = listener;
        return () => {
          sessionListener = null;
        };
      },
      refresh: () => undefined,
      current: () => thread,
      rebind,
      revoke,
      notFound: (listener) => {
        notFoundListener = listener;
        return () => {
          notFoundListener = null;
        };
      },
    },
  });
  resources.push(resource);
  return {
    resource,
    core,
    restCommands,
    calls,
    sends,
    sendInputs,
    refusals,
    continued,
    name: (
      session:
        | (Omit<CloudChatSession, 'activeTurnId'> & {
            readonly activeTurnId?: string | null;
          })
        | null,
    ) =>
      sessionListener?.(
        session === null ? null : { activeTurnId: null, ...session },
      ),
    accept: () => pendingSends.shift()?.(),
    /** The thread (the current one unless named), under `scope`, is refused as not found. */
    lose: (scope = 'ws-1/task-1', refused: object = thread) =>
      notFoundListener?.(scope, refused),
    /** A reconnect binds a fresh thread; returns the replaced one. */
    replace: (): object => {
      const replaced = thread;
      thread = {};
      return replaced;
    },
    /** Rebinds of the chat's web core thread. */
    rebind,
    revoke,
  };
}

const deliveries = (h: ReturnType<typeof harness>) =>
  h.resource
    .getSnapshot()
    .localDeliveries.map(({ status, acceptedMessageId }) => ({
      status,
      ...(acceptedMessageId === undefined ? {} : { acceptedMessageId }),
    }));

/** A turn Core reports running, with the execution Stop and Send now interrupt. */
const RUNNING = {
  turn: {
    turnId: 'turn-9',
    queueOrder: '1',
    clientRequestId: 'request-9',
    userMessageId: 'message-9',
    inferenceRunId: 'run-9',
    assistantMessageId: null,
    status: 'RUNNING',
  },
  execution: {
    sourceKey: 'source-9',
    turnId: 'turn-9',
    userMessageId: 'message-9',
    inferenceRunId: 'run-9',
    executionGeneration: 1,
  },
};

describe("an open cloud chat's store bound from its web core thread (CAN-6509)", () => {
  it.each([false, true])(
    "adopts the thread's session and keeps retry metadata out of the REST body: %s",
    async (deliveryRetry) => {
      let posted: RequestInit | undefined;
      const fetch = jest.fn(
        async (_url: RequestInfo | URL, init?: RequestInit) => {
          posted = init;
          return new Response('{}', { status: 500 });
        },
      );
      const transport = createConversationV2Transport({ fetch });
      const binding = transport.adopt(CHAT, {
        sessionId: 'session-1',
        protocolVersion: 2,
      });
      expect(binding).toEqual({
        chatId: CHAT,
        sessionId: 'session-1',
        protocolVersion: 2,
        adapter: 'conversation-v2',
        bindingGeneration: 1,
      });
      const sent = transport.send(CHAT, binding, {
        clientRequestId: 'request-1',
        content: 'Hello',
        deliveryRetry,
      });
      await expect(sent).rejects.toMatchObject({ status: 500 });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(
        new Headers(posted?.headers).get('X-Cloud-Turn-Delivery-Attempt'),
      ).toBe(deliveryRetry ? 'retry' : 'initial');
      expect(posted?.body).toBe(
        JSON.stringify({ clientRequestId: 'request-1', content: 'Hello' }),
      );
    },
  );

  it("revokes a shared chat's recipient whose thread the web core no longer finds, and nobody else's (CAN-6924)", async () => {
    for (const recipient of [true, false]) {
      const h = harness({ recipient });
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await flush();
      expect(h.resource.getSnapshot().hostStatus).toBe('ready');
      h.lose();
      await flush();
      expect(h.resource.getSnapshot().hostStatus).toBe(
        recipient ? 'revoked' : 'ready',
      );
      // Revoked stays revoked: a later open reads nothing.
      if (recipient) {
        await h.resource.open();
        expect(h.resource.getSnapshot().hostStatus).toBe('revoked');
        expect(h.calls).toEqual(['adopt session-1', 'snapshot']);
      }
    }
  });

  it("keeps a recipient whose chat's task moved, as the refreshed listing still shares it, and revokes one it no longer does (CAN-6924)", async () => {
    for (const shared of [true, false]) {
      const recheckShare = jest.fn(async () => shared);
      const h = harness({ recipient: true, recheckShare });
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await flush();
      // The task's root closed: its surviving tabs moved to a new task.
      h.lose();
      await flush();
      expect(recheckShare).toHaveBeenCalledTimes(1);
      expect(h.resource.getSnapshot().hostStatus).toBe(
        shared ? 'ready' : 'revoked',
      );
      // Its account generation stays usable: the chat opens again.
      await h.resource.open();
      await flush();
      expect(h.resource.getSnapshot().hostStatus).toBe(
        shared ? 'ready' : 'revoked',
      );
    }
  });

  it('hears a refusal only once opened, so a binding built in a render React dropped never rechecks (CAN-6924)', async () => {
    const recheckShare = jest.fn(async () => true);
    const h = harness({ recipient: true, recheckShare });
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    // Built, as a render does, and never opened: Strict Mode's second render.
    h.lose();
    await flush();
    expect(recheckShare).not.toHaveBeenCalled();
    expect(h.rebind).not.toHaveBeenCalled();
    // The committed binding opens, and a refusal is rechecked once.
    await h.resource.open();
    await flush();
    h.lose();
    await flush();
    expect(recheckShare).toHaveBeenCalledTimes(1);
    expect(h.resource.getSnapshot().hostStatus).toBe('ready');
  });

  it("closes a recipient's thread once their share is revoked, and keeps it when the recheck confirms it (CAN-6924)", async () => {
    for (const shared of [false, true]) {
      const h = harness({
        recipient: true,
        recheckShare: jest.fn(async () => shared),
      });
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await flush();
      h.lose();
      await flush();
      expect(h.revoke).toHaveBeenCalledTimes(shared ? 0 : 1);
      // A later refusal of a revoked binding closes nothing more.
      if (!shared) {
        h.lose();
        await flush();
        expect(h.revoke).toHaveBeenCalledTimes(1);
      }
      expect(h.resource.getSnapshot().hostStatus).toBe(
        shared ? 'ready' : 'revoked',
      );
    }
  });

  it('revokes a recipient when the listing refresh after their not_found fails or never lands, whatever the earlier listing said (CAN-6924)', async () => {
    for (const outcome of ['failed', 'timed out'] as const) {
      const waiters: ListingWaiter[] = [];
      // The rows from before the refresh still list the chat as shared.
      const listedBefore = true;
      const recheckShare = jest.fn(
        async () =>
          (await awaitListedRevision(
            (waiter) => waiters.push(waiter),
            1,
            20,
          )) && listedBefore,
      );
      const h = harness({ recipient: true, recheckShare });
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await flush();
      h.lose();
      await flush();
      if (outcome === 'failed') settleListingWaiters(waiters, 1, false);
      else await new Promise((resolve) => setTimeout(resolve, 30));
      await flush();
      expect(recheckShare).toHaveBeenCalledTimes(1);
      expect(h.resource.getSnapshot().hostStatus).toBe('revoked');
    }
  });

  it('rechecks a recipient once per scope, rebinding their refused thread when still shared, so a server that keeps refusing it revokes it (CAN-6924)', async () => {
    const recheckShare = jest.fn(async () => true);
    const h = harness({ recipient: true, recheckShare });
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await h.resource.open();
    await flush();
    h.lose('ws-1/task-1');
    await flush();
    expect(h.resource.getSnapshot().hostStatus).toBe('ready');
    // Still shared under the same scope: a fresh thread, or the feed stays dead.
    expect(h.rebind).toHaveBeenCalledTimes(1);
    // Refused again under the scope the recheck kept it listed in.
    h.lose('ws-1/task-1');
    await flush();
    expect(recheckShare).toHaveBeenCalledTimes(1);
    expect(h.rebind).toHaveBeenCalledTimes(1);
    expect(h.resource.getSnapshot().hostStatus).toBe('revoked');
  });

  it('drops a share recheck whose thread a reconnect replaced: a late refusal never revokes, a late confirmation never rebinds (CAN-6924)', async () => {
    for (const outcome of ['refused', 'failed', 'confirmed'] as const) {
      let settle = (): void => undefined;
      const recheckShare = jest.fn(
        () =>
          new Promise<boolean>((resolve, reject) => {
            settle = () =>
              outcome === 'failed'
                ? reject(new Error('The listing read failed.'))
                : resolve(outcome === 'confirmed');
          }),
      );
      const h = harness({ recipient: true, recheckShare });
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await flush();
      h.lose();
      await flush();
      // A reconnect binds a healthy thread while the listing refresh runs.
      h.replace();
      settle();
      await flush();
      expect(h.resource.getSnapshot().hostStatus).toBe('ready');
      expect(h.rebind).not.toHaveBeenCalled();
    }
  });

  it("rechecks a replacement refused while the old thread's recheck is pending, and drops the old result (CAN-6924)", async () => {
    const settles: ((shared: boolean) => void)[] = [];
    const recheckShare = jest.fn(
      () =>
        new Promise<boolean>((resolve) => {
          settles.push(resolve);
        }),
    );
    const h = harness({ recipient: true, recheckShare });
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await h.resource.open();
    await flush();
    h.lose();
    await flush();
    h.replace();
    // The replacement is refused under the same scope before the old recheck lands.
    h.lose();
    await flush();
    expect(recheckShare).toHaveBeenCalledTimes(2);
    expect(h.resource.getSnapshot().hostStatus).toBe('ready');
    settles[0]?.(false);
    await flush();
    expect(h.resource.getSnapshot().hostStatus).toBe('ready');
    settles[1]?.(true);
    await flush();
    expect(h.rebind).toHaveBeenCalledTimes(1);
    expect(h.resource.getSnapshot().hostStatus).toBe('ready');
  });

  it('binds from the named session with no REST discovery or stream, reads its snapshot, and sends over the web core', async () => {
    const h = harness();
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await h.resource.open();
    await flush();
    expect(h.calls).toEqual(['adopt session-1', 'snapshot']);
    const view = h.resource.getSnapshot();
    expect(view.binding?.coreSessionId).toBe('session-1');
    expect(view.attachment).toBe('attached');
    const requestId = h.resource.send({ content: 'Hello' });
    await flush();
    expect(h.sends).toEqual([requestId]);
    h.accept();
    await flush();
    expect(deliveries(h)).toEqual([
      { status: 'accepted', acceptedMessageId: 'message-1' },
    ]);
    // Accepted sends retire once the thread's transcript holds them (S3).
    h.resource.observeTranscriptMessageIds?.(new Set(['message-1']));
    expect(deliveries(h)).toEqual([]);
    expect(h.calls).toEqual(['adopt session-1', 'snapshot']);
  });

  it('keeps a send made during a worktree rebuild queued and resends it under its key, with no failure (REG-3119)', async () => {
    // Before the store reads its clock, so the Retry-After runs on these.
    jest.useFakeTimers();
    try {
      const h = harness();
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await jest.advanceTimersByTimeAsync(0);
      // As the queue route reads the web core's refusal of a 503 send.
      h.refusals.push(
        new ConversationTransportError(
          'This worktree is being rebuilt. Check again in a moment.',
          {
            status: 503,
            retryable: true,
            uncertain: true,
            code: 'cloud-worktree-recovery-in-progress',
            retryAfterMs: 50,
          },
        ),
      );
      const requestId = h.resource.send({ content: 'Hello' });
      // The refusal is read at once; its Retry-After holds the resend.
      await jest.advanceTimersByTimeAsync(49);
      expect(h.sends).toEqual([requestId]);
      expect(deliveries(h)).toEqual([{ status: 'queued' }]);
      // Resent under its key once the Retry-After passes.
      await jest.advanceTimersByTimeAsync(1);
      expect(h.sends).toEqual([requestId, requestId]);
      expect(h.sendInputs.map((input) => input.deliveryRetry)).toEqual([
        undefined,
        true,
      ]);
      h.accept();
      await jest.advanceTimersByTimeAsync(0);
      expect(deliveries(h)).toEqual([
        { status: 'accepted', acceptedMessageId: 'message-1' },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps a rebuild-refused send queued when its session ends mid-wait and the rebuild refuses the continuation too, resending it once under its key (REG-3119)', async () => {
    jest.useFakeTimers();
    try {
      let rebuilding = true;
      const h = harness({
        continueSession: async (sourceSessionId) => {
          // As the page's fork route reads a rebuild's 503 (Retry-After: 1).
          if (rebuilding)
            throw new CloudRequestError(
              503,
              'cloud-worktree-recovery-in-progress',
              null,
              'This worktree is being rebuilt. Check again in a moment.',
              1,
            );
          h.core.sessionId = `continued-${sourceSessionId}`;
          h.core.sessionStatus = 'OPEN';
          await h.resource.rediscover();
        },
      });
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await jest.advanceTimersByTimeAsync(0);
      h.refusals.push(
        new ConversationTransportError(
          'This worktree is being rebuilt. Check again in a moment.',
          {
            status: 503,
            retryable: true,
            uncertain: true,
            code: 'cloud-worktree-recovery-in-progress',
            retryAfterMs: 50,
          },
        ),
      );
      const requestId = h.resource.send({ content: 'Hello' });
      await jest.advanceTimersByTimeAsync(0);
      // The bound session ends during the Retry-After wait.
      h.core.sessionStatus = 'FAILED';
      h.name({ sessionId: 'session-1', runtimeStatus: 'failed' });
      await jest.advanceTimersByTimeAsync(50);
      // The rebuild refuses the continuation: still queued, nothing failed.
      expect(h.continued).toEqual(['session-1']);
      expect(deliveries(h)).toEqual([{ status: 'queued' }]);
      rebuilding = false;
      await jest.advanceTimersByTimeAsync(1_000);
      expect(h.continued).toEqual(['session-1', 'session-1']);
      expect(h.resource.getSnapshot().binding?.coreSessionId).toBe(
        'continued-session-1',
      );
      expect(h.sends).toEqual([requestId, requestId]);
      expect(deliveries(h)).toEqual([{ status: 'posting' }]);
      h.accept();
      await jest.advanceTimersByTimeAsync(0);
      // Accepted on the new session, whose later snapshot retires it.
      expect(deliveries(h)).toEqual([]);
      expect(h.sends).toEqual([requestId, requestId]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('opens no REST stream for a chat bound over REST at load once its thread names the session', async () => {
    const h = harness();
    await h.resource.open();
    await flush();
    // REST discovered and read it; the stream waits for the thread.
    expect(h.calls).toEqual(['discover session-1', 'snapshot']);
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await flush();
    expect(h.calls).toEqual([
      'discover session-1',
      'snapshot',
      'adopt session-1',
      'snapshot',
    ]);
    expect(h.resource.getSnapshot().attachment).toBe('attached');
  });

  it('opens no REST stream while the thread names no session or is slow to read, and moves once it names the session', async () => {
    const named = harness();
    named.name(null);
    await named.resource.open();
    await flush();
    expect(named.calls).toEqual(['discover session-1', 'snapshot']);
    jest.useFakeTimers();
    try {
      const h = harness();
      const opened = h.resource.open();
      await jest.advanceTimersByTimeAsync(10);
      await opened;
      // A healthy thread that answers only after 5 s (CAN-7248).
      await jest.advanceTimersByTimeAsync(5_000);
      expect(h.calls).toEqual(['discover session-1', 'snapshot']);
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await jest.advanceTimersByTimeAsync(10);
      expect(h.calls).toEqual([
        'discover session-1',
        'snapshot',
        'adopt session-1',
        'snapshot',
      ]);
      expect(h.resource.getSnapshot().attachment).toBe('attached');
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the REST stream closed across its outbox read when the thread names none', async () => {
    let hydrated = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      hydrated = resolve;
    });
    const h = harness({ hydration: () => gate });
    const opened = h.resource.open();
    await flush();
    // The thread names none while the outbox is still being read.
    h.name(null);
    await flush();
    // The snapshot read is out alongside the outbox read (CAN-6863), and
    // nothing attaches before the outbox is read, or after.
    expect(h.calls).toEqual(['discover session-1', 'snapshot']);
    expect(h.resource.getSnapshot().attachment).not.toBe('attached');
    hydrated();
    await opened;
    await flush();
    expect(h.calls).toEqual(['discover session-1', 'snapshot']);
    expect(h.resource.getSnapshot().attachment).not.toBe('attached');
  });

  it('re-reads the snapshot when the thread reports a runtime change, as the REST stream would have updated it', async () => {
    const h = harness();
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await h.resource.open();
    await flush();
    h.core.turns = [RUNNING.turn];
    h.core.activeExecution = RUNNING.execution;
    h.name({
      sessionId: 'session-1',
      runtimeStatus: 'streaming',
      activeTurnId: 'turn-9',
    });
    await flush();
    expect(h.calls).toEqual(['adopt session-1', 'snapshot', 'snapshot']);
    expect(h.resource.getSnapshot().activeExecution?.turnId).toBe('turn-9');
    // The same session and runtime again reads nothing more.
    h.name({
      sessionId: 'session-1',
      runtimeStatus: 'streaming',
      activeTurnId: 'turn-9',
    });
    await flush();
    expect(h.calls).toEqual(['adopt session-1', 'snapshot', 'snapshot']);
  });

  it("re-reads the snapshot when the thread's agent tasks change, as background work can end with the runtime unchanged", async () => {
    const h = harness();
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await h.resource.open();
    await flush();
    h.resource.readWebCoreSnapshot?.();
    await flush();
    expect(h.calls).toEqual(['adopt session-1', 'snapshot', 'snapshot']);
  });

  // The thread hands over each batch's agent work; the store reads only for
  // what it does not show, or may not show once a read still out lands
  // (CAN-6746).
  describe('agent work the thread reports (CAN-6746)', () => {
    const parked = {
      reason: 'wake_limit',
      since: '2026-11-18T12:00:00.000Z',
    };
    const none = { wakeParked: null, backgroundWork: null };
    async function opened(): Promise<ReturnType<typeof harness>> {
      const h = harness();
      h.core.wakeParked = null;
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await flush();
      return h;
    }

    it('reads nothing for agent work it shows, and once for agent work it does not', async () => {
      const h = await opened();
      for (let batch = 0; batch < 5; batch += 1)
        h.resource.readWebCoreSnapshot?.(none);
      await flush();
      expect(h.calls).toEqual(['adopt session-1', 'snapshot']);
      h.core.wakeParked = parked;
      h.resource.readWebCoreSnapshot?.({ ...none, wakeParked: parked });
      await flush();
      expect(h.calls).toEqual(['adopt session-1', 'snapshot', 'snapshot']);
      expect(h.resource.getSnapshot().wakeParked).toEqual(parked);
    });

    it('compares agent work reported while it hydrates with its first snapshot, reading once when that snapshot shows it', async () => {
      let hydrated = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        hydrated = resolve;
      });
      const h = harness({ hydration: () => gate });
      h.core.wakeParked = parked;
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      const opening = h.resource.open();
      await flush();
      h.resource.readWebCoreSnapshot?.({ ...none, wakeParked: parked });
      hydrated();
      await opening;
      await new Promise((resolve) => setTimeout(resolve, 300)); // a backoff
      await flush();
      expect(h.calls).toEqual(['adopt session-1', 'snapshot']);
      expect(h.resource.getSnapshot().wakeParked).toEqual(parked);
    });

    it('compares background work as it reads it, so a report it cannot fully read costs no read per batch', async () => {
      const h = harness();
      const unreadable = {
        liveTaskCount: 1,
        capExpiresAt: 'soon',
        warnAt: 'soon',
        extendable: true,
      };
      h.core.wakeParked = null;
      // As the REST wire reads Core's report: its unreadable times as none.
      h.core.backgroundWork = {
        ...unreadable,
        capExpiresAt: null,
        warnAt: null,
      };
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await h.resource.open();
      await flush();
      for (let batch = 0; batch < 5; batch += 1)
        h.resource.readWebCoreSnapshot?.({
          wakeParked: null,
          backgroundWork: unreadable,
        });
      await flush();
      expect(h.calls).toEqual(['adopt session-1', 'snapshot']);
    });

    it('ends unpaused when a resume it already shows arrives while a read that will answer parked is out', async () => {
      const h = await opened();
      let answer: () => void = () => undefined;
      h.core.gate = new Promise<void>((resolve) => {
        answer = resolve;
      });
      h.core.wakeParked = parked;
      h.resource.readWebCoreSnapshot?.({ ...none, wakeParked: parked });
      await flush();
      h.core.wakeParked = null;
      h.resource.readWebCoreSnapshot?.(none);
      answer();
      await new Promise((resolve) => setTimeout(resolve, 300)); // its backoff
      await flush();
      expect(h.resource.getSnapshot().wakeParked).toBeNull();
      expect(h.calls).toEqual([
        'adopt session-1',
        'snapshot',
        'snapshot',
        'snapshot',
      ]);
    });

    it('reads once for a batch whose runtime change starts a read before its agent work is handed over', async () => {
      const h = await opened();
      h.core.wakeParked = parked;
      h.core.turns = [RUNNING.turn];
      h.core.activeExecution = RUNNING.execution;
      h.name({
        sessionId: 'session-1',
        runtimeStatus: 'streaming',
        activeTurnId: 'turn-9',
      });
      h.resource.readWebCoreSnapshot?.({ ...none, wakeParked: parked });
      await new Promise((resolve) => setTimeout(resolve, 300));
      await flush();
      expect(h.calls).toEqual(['adopt session-1', 'snapshot', 'snapshot']);
      expect(h.resource.getSnapshot().wakeParked).toEqual(parked);
    });
  });

  it('reads again when the runtime changes during a read, so an ended turn does not linger', async () => {
    const h = harness();
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await h.resource.open();
    await flush();
    let answer: () => void = () => undefined;
    h.core.gate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    h.core.turns = [RUNNING.turn];
    h.core.activeExecution = RUNNING.execution;
    h.name({
      sessionId: 'session-1',
      runtimeStatus: 'streaming',
      activeTurnId: 'turn-9',
    });
    await flush();
    // The turn ends while that read is still out.
    h.core.turns = [];
    h.core.activeExecution = null;
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await flush();
    answer();
    await new Promise((resolve) => setTimeout(resolve, 300)); // its backoff
    await flush();
    expect(h.calls).toEqual([
      'adopt session-1',
      'snapshot',
      'snapshot',
      'snapshot',
    ]);
    expect(h.resource.getSnapshot().running).toBe(false);
    expect(h.resource.getSnapshot().activeExecution).toBeNull();
  });

  it('retries a re-read that failed, so the runtime change it was for still lands', async () => {
    const h = harness();
    h.core.turns = [RUNNING.turn];
    h.core.activeExecution = RUNNING.execution;
    h.name({
      sessionId: 'session-1',
      runtimeStatus: 'streaming',
      activeTurnId: 'turn-9',
    });
    await h.resource.open();
    await flush();
    expect(h.resource.getSnapshot().running).toBe(true);
    h.core.turns = [];
    h.core.activeExecution = null;
    h.core.failNext = true;
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await flush();
    expect(h.resource.getSnapshot().running).toBe(true); // the read failed
    await new Promise((resolve) => setTimeout(resolve, 400));
    await flush();
    expect(h.calls).toEqual([
      'adopt session-1',
      'snapshot',
      'snapshot',
      'snapshot',
    ]);
    expect(h.resource.getSnapshot().running).toBe(false);
  });

  it('stops re-reading after a re-read that cannot be retried', async () => {
    const h = harness();
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await h.resource.open();
    await flush();
    h.core.failWith = new ConversationTransportError('Forbidden', {
      status: 403,
    });
    h.name({ sessionId: 'session-1', runtimeStatus: 'streaming' });
    await new Promise((resolve) => setTimeout(resolve, 600));
    await flush();
    expect(h.calls).toEqual(['adopt session-1', 'snapshot', 'snapshot']);
  });

  it('continues a failed session over REST once, follows the chat to its new session, and sends there', async () => {
    const h = harness();
    h.core.sessionStatus = 'FAILED';
    h.name({ sessionId: 'session-1', runtimeStatus: 'failed' });
    await h.resource.open();
    await flush();
    const requestId = h.resource.send({ content: 'Hello again' });
    await flush();
    // The thread still names the ended session: REST says where the chat
    // is, and the rebound binding opens no REST stream either (CAN-7248).
    expect(h.continued).toEqual(['session-1']);
    expect(h.calls).toEqual([
      'adopt session-1',
      'snapshot',
      'discover continued-session-1',
      'snapshot',
    ]);
    expect(h.resource.getSnapshot().binding?.coreSessionId).toBe(
      'continued-session-1',
    );
    expect(h.sends).toEqual([requestId]);
    h.accept();
    await flush();
    // The thread catches up and the chat moves onto it, with nothing re-sent.
    h.name({ sessionId: 'continued-session-1', runtimeStatus: 'idle' });
    await flush();
    expect(h.calls).toContain('adopt continued-session-1');
    expect(h.continued).toEqual(['session-1']);
    expect(h.sends).toEqual([requestId]);
    // The new binding's snapshot is later than the accepted state: retired.
    expect(deliveries(h)).toEqual([]);
  });

  it('stays bound over REST, with no stream, while the thread still names an older session than the chat', async () => {
    const h = harness();
    h.core.sessionId = 'session-2';
    await h.resource.open();
    await flush();
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await flush();
    expect(h.calls).toEqual(['discover session-2', 'snapshot']);
    expect(h.resource.getSnapshot().binding?.coreSessionId).toBe('session-2');
  });

  it('keeps a chat on REST while its continuation runs, so it continues once', async () => {
    let continuing = true;
    const h = harness({
      continueSession: () =>
        new Promise<void>((resolve) => {
          if (!continuing) resolve();
        }),
    });
    h.core.sessionStatus = 'FAILED';
    h.name(null); // At load the thread names none: bound over REST, no stream.
    await h.resource.open();
    await flush();
    h.resource.send({ content: 'Hello again' });
    await flush();
    expect(h.continued).toEqual(['session-1']);
    // The thread's first read names the ended session mid-continuation.
    h.name({ sessionId: 'session-1', runtimeStatus: 'failed' });
    await flush();
    continuing = false;
    expect(h.calls).toEqual(['discover session-1', 'snapshot']);
    expect(h.continued).toEqual(['session-1']);
  });

  it('keeps a chat on REST while a queued prompt is being edited, posting nothing until the edit ends', async () => {
    const h = harness();
    h.name(null); // At load the thread names none: bound over REST, no stream.
    await h.resource.open();
    await flush();
    const requestId = h.resource.send({ content: 'Draft' });
    h.resource.setDeliveryEditLock(requestId, true);
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await flush();
    expect(h.calls).toEqual(['discover session-1', 'snapshot']);
    expect(h.sends).toEqual([]);
    h.resource.setDeliveryEditLock(requestId, false);
    await flush();
    expect(h.sends).toEqual([requestId]);
    h.accept();
    await flush();
    expect(h.calls).toContain('adopt session-1');
    expect(h.sends).toEqual([requestId]);
  });

  it('backs off a move when a send starts while the account generation activates, delivering it once', async () => {
    let activations = 0;
    let activated: () => void = () => undefined;
    const h = harness({
      activation: () => {
        activations += 1;
        // Only the move's first activation is slow.
        return activations !== 2
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              activated = resolve;
            });
      },
    });
    h.name(null); // At load the thread names none: bound over REST, no stream.
    await h.resource.open();
    await flush();
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await flush();
    expect(activations).toBe(2); // the move is activating
    const requestId = h.resource.send({ content: 'Hello' });
    await flush();
    expect(h.sends).toEqual([requestId]);
    activated();
    await flush();
    expect(h.calls).toEqual(['discover session-1', 'snapshot']);
    h.accept();
    await flush();
    // Idle again, the move completes: the send was not repeated, and the new
    // binding's later snapshot retires it rather than leaving it uncertain.
    expect(h.calls).toContain('adopt session-1');
    expect(h.sends).toEqual([requestId]);
    expect(deliveries(h)).toEqual([]);
  });

  describe('Send now on a chat bound from its thread', () => {
    const queued = {
      turnId: 'turn-q',
      clientRequestId: 'request-q',
      messageId: 'message-q',
      queueOrder: '2',
      revision: 1,
      enqueuedAtMs: 0,
      text: 'Next',
      promptSource: 'human' as const,
      hasAttachments: false,
    };
    const sendNow = (h: ReturnType<typeof harness>) => {
      const view = () => h.resource.getSnapshot();
      return createConversationV2QueueCommands({
        commands: h.resource,
        getState: () => queueCommandStateOf(view()),
        getExecutionState: () => executionStateOfView(view()),
        uuid: () => 'command-1',
      }).force('conversation-v2-request:request-q');
    };
    const running = async () => {
      const h = harness();
      h.core.turns = [RUNNING.turn];
      h.core.activeExecution = RUNNING.execution;
      h.name({
        sessionId: 'session-1',
        runtimeStatus: 'streaming',
        activeTurnId: 'turn-9',
      });
      await h.resource.open();
      await flush();
      h.resource.observeWebCoreQueue?.({
        sessionId: 'session-1',
        stateVersion: '5',
        entries: [queued],
      });
      return h;
    };

    it("interrupts the running execution by Core's source key", async () => {
      const h = await running();
      await expect(sendNow(h)).resolves.toEqual({ kind: 'submitted' });
      expect(h.restCommands).toEqual([
        { turnId: 'turn-q', operation: 'promote', interruptTurnId: 'source-9' },
      ]);
    });

    it('promotes with no interrupt once the thread reports the turn ended', async () => {
      const h = await running();
      h.core.turns = [];
      h.core.activeExecution = null;
      h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
      await flush();
      expect(h.resource.getSnapshot().activeExecution).toBeNull();
      await expect(sendNow(h)).resolves.toEqual({ kind: 'submitted' });
      expect(h.restCommands).toEqual([
        { turnId: 'turn-q', operation: 'promote', interruptTurnId: undefined },
      ]);
    });
  });

  it('reads an adopted chat from a fresh snapshot, not the turns cached over REST, and keeps its edit-hold support', async () => {
    const h = harness();
    h.core.turns = [RUNNING.turn];
    h.core.capabilities = { queuedEditHold: true };
    await h.resource.open();
    await flush();
    expect(h.resource.getSnapshot().running).toBe(true);
    // The turn ends before the thread's first read names the session.
    h.core.turns = [];
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await flush();
    expect(h.calls).toContain('adopt session-1');
    const view = h.resource.getSnapshot();
    expect(view.activeExecution).toBeNull();
    expect(view.running).toBe(false);
    expect(view.queuedEditHoldSupported).toBe(true);
  });

  it('moves a REST-bound chat once its thread names a session, only after a send in flight lands, delivering it once', async () => {
    const h = harness();
    h.name(null); // At load the thread names none: bound over REST, no stream.
    await h.resource.open();
    await flush();
    expect(h.calls).toEqual(['discover session-1', 'snapshot']);
    const requestId = h.resource.send({ content: 'Hello' });
    await flush();
    expect(h.sends).toEqual([requestId]);
    // The thread names the session while the send is still posting: the
    // REST store keeps the chat until it lands.
    h.name({ sessionId: 'session-1', runtimeStatus: 'streaming' });
    await flush();
    expect(h.calls).toEqual(['discover session-1', 'snapshot']);
    h.accept();
    await flush();
    expect(h.calls).toEqual([
      'discover session-1',
      'snapshot',
      'adopt session-1',
      'snapshot',
    ]);
    expect(h.sends).toEqual([requestId]);
    // Delivered once and settled: the new binding's snapshot is later than
    // its accepted state, so it is retired, not left uncertain.
    expect(deliveries(h)).toEqual([]);
    expect(h.resource.getSnapshot().attachment).toBe('attached');
  });

  it('reopens on the next session the thread names, and detaches when the thread closes', async () => {
    const h = harness();
    h.name({ sessionId: 'session-1', runtimeStatus: 'idle' });
    await h.resource.open();
    await flush();
    h.name({ sessionId: 'session-2', runtimeStatus: 'idle' });
    await flush();
    expect(h.calls).toEqual([
      'adopt session-1',
      'snapshot',
      'adopt session-2',
      'snapshot',
    ]);
    expect(h.resource.getSnapshot().binding?.coreSessionId).toBe('session-2');
    // A thread that closes leaves the binding detached, not rediscovered.
    h.name(null);
    await flush();
    expect(h.resource.getSnapshot().attachment).toBe('detached');
    expect(h.calls).toEqual([
      'adopt session-1',
      'snapshot',
      'adopt session-2',
      'snapshot',
    ]);
  });
});
