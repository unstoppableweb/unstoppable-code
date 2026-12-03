import {
  ConversationV2GenerationRevokedError,
  CONVERSATION_V2_PERSISTENCE_REVOKED,
  createConversationV2Persistence,
  createSharedConversationV2Persistence,
  type ConversationV2CacheRecord,
  type ConversationV2Persistence,
} from '@/lib/cloud-client/persistence/conversation-v2-persistence';
import {
  initialConversationV2State,
  reduceConversationV2,
} from '@/lib/cloud-client/session-v2/reducer';
import {
  createConversationV2Store,
  type ConversationV2WebCoreSession,
} from '@/lib/cloud-client/session-v2/store';
import {
  createConversationHostBindingResource,
  type WebCoreBindingConversation,
} from '@/lib/cloud-client/session-v2/host-binding';
import type { ConversationHostAdapter } from '@/lib/cloud-client/conversation-host-binding';
import {
  CONVERSATION_DELIVERY_UNSAVED,
  holdsConversationBinding,
} from '@/lib/cloud-client/session-v2/send-failure-notices';
import {
  parseConversationHistoryPage,
  parseConversationSnapshot,
} from '@/lib/cloud/conversation-v2-wire';
import {
  ConversationTransportError,
  type ConversationBinding,
} from '@/lib/cloud-client/transport/conversation-v2-transport-contract';
import { type ConversationV2Transport } from '@/lib/cloud-client/transport/conversation-v2-transport';

// CAN-6863: an open v2 chat's first load. The snapshot read leaves while the
// cache read is still out, and the cache is applied before the answer, so a
// cache read that lands late never replaces the network state. One page
// shares one persistence: an account generation activates once, and a
// generation revoked after that is still refused.

const ACCOUNT = 'account-1';
const GENERATION = 'generation-1';
const CHAT = 'chat-1';
const SESSION = 'session-1';

/** Waits on real timers until `done`, for the cache's own open and writes. */
async function until(done: () => boolean): Promise<void> {
  for (let tries = 0; !done(); tries += 1) {
    if (tries > 500) throw new Error('Timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The page's cache as a binding gets it: a lease on the shared cache. */
function leased(indexedDB: IDBFactory): ConversationV2Persistence {
  const lease = createSharedConversationV2Persistence(() =>
    createConversationV2Persistence({ indexedDB }),
  ).lease();
  lease.acquire();
  return lease;
}

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 0));
};

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const binding: ConversationBinding = {
  chatId: CHAT,
  sessionId: SESSION,
  protocolVersion: 2,
  adapter: 'conversation-v2',
  bindingGeneration: 1,
};

const message = (id: string, seq: number, text: string) => ({
  id,
  seq,
  role: 'ASSISTANT',
  content: [{ type: 'text', text }],
  clientRequestId: `request-${id}`,
  createdAt: '2026-11-14T10:00:00.000Z',
  updatedAt: '2026-11-14T10:00:00.000Z',
  turnId: null,
});

const snapshot = (
  stateVersion: string,
  messages: readonly ReturnType<typeof message>[],
) => ({
  protocolVersion: 2,
  sessionId: SESSION,
  stateVersion,
  sessionStatus: 'OPEN',
  messages,
  turns: [],
  pendingTurnCount: 0,
  hasMoreHistory: false,
  historyCursor: null,
  eventAfter: '0',
  streamResume: 'resume-1',
});

/** What an earlier visit left in the cache: the chat at an older state. */
function cachedRecord(): ConversationV2CacheRecord {
  const state = reduceConversationV2(initialConversationV2State(binding), {
    type: 'snapshot.install',
    binding,
    snapshot: parseConversationSnapshot(
      snapshot('3', [message('message-cached', 1, 'from the cache')]),
    ),
  });
  return {
    accountKey: ACCOUNT,
    authGeneration: GENERATION,
    chatId: CHAT,
    state,
    draftText: '',
    updatedAtMs: 1,
  };
}

function harness(
  cacheRead: Promise<ConversationV2CacheRecord | null>,
  webCore?: { readonly session: ConversationV2WebCoreSession | null },
) {
  const calls: string[] = [];
  /** The draft each cache write carried. */
  const writes: string[] = [];
  const answer = deferred<void>();
  const persistence: ConversationV2Persistence = {
    get: async () => {
      calls.push('cache read');
      const record = await cacheRead;
      calls.push('cache landed');
      return record;
    },
    put: async (record) => {
      writes.push(record.draftText);
      return record;
    },
    activateAccountGeneration: async () => undefined,
    uncached: () => false,
    revokeAccount: async () => undefined,
    close: () => undefined,
  };
  const transport = {
    snapshot: async (_chatId: string, bound: ConversationBinding) => {
      calls.push('snapshot read');
      await answer.promise;
      calls.push('snapshot answered');
      return {
        binding: bound,
        value: snapshot('5', [
          message('message-network', 2, 'from the network'),
        ]),
      };
    },
    attach: () => () => undefined,
    invalidate: () => undefined,
  };
  const store = createConversationV2Store({
    binding,
    // The fake implements what a first load uses.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    transport: transport as unknown as ConversationV2Transport,
    persistence,
    accountKey: ACCOUNT,
    authGeneration: GENERATION,
    ...(webCore === undefined ? {} : { webCore }),
  });
  return { store, calls, answer, writes };
}

describe("an open v2 chat's first load (CAN-6863)", () => {
  it('reads the snapshot while the cache read is still out', async () => {
    const cache = deferred<ConversationV2CacheRecord | null>();
    const { store, calls, answer } = harness(cache.promise);
    const started = store.start();
    await flush();
    // Both reads are out before either answers.
    expect(calls).toEqual(['snapshot read', 'cache read']);
    cache.resolve(null);
    answer.resolve();
    await started;
    await flush();
    expect(store.getSnapshot().stateVersion).toBe('5');
    store.dispose();
  });

  it('shows the network state when the network answers first and the cache lands after', async () => {
    const cache = deferred<ConversationV2CacheRecord | null>();
    const { store, calls, answer } = harness(cache.promise);
    const started = store.start();
    await flush();
    answer.resolve();
    await flush();
    cache.resolve(cachedRecord());
    await started;
    await flush();
    expect(calls).toEqual([
      'snapshot read',
      'cache read',
      'snapshot answered',
      'cache landed',
    ]);
    const state = store.getSnapshot();
    expect(state.status).toBe('ready');
    expect(state.stateVersion).toBe('5');
    expect(state.messages.map((row) => row.id)).toContain('message-network');
    store.dispose();
  });

  // The first answer is held for the cache, so a change the web core thread
  // reports meanwhile postdates it: with no REST stream, only a re-read
  // brings that change in.
  const RUNNING = { runtimeStatus: 'RUNNING', activeTurnId: 'turn-1' };
  const reads = (calls: readonly string[]) =>
    calls.filter((call) => call === 'snapshot read').length;
  const backoff = () => new Promise((resolve) => setTimeout(resolve, 300));

  it('reads again when the thread reports a change while the first answer waits for the cache', async () => {
    const cache = deferred<ConversationV2CacheRecord | null>();
    const { store, calls, answer } = harness(cache.promise, {
      session: RUNNING,
    });
    const started = store.start();
    await flush();
    answer.resolve();
    await flush();
    store.observeWebCoreSession({ runtimeStatus: 'OPEN', activeTurnId: null });
    cache.resolve(null);
    await started;
    await backoff();
    await flush();
    expect(reads(calls)).toBe(2);
    store.dispose();
  });

  it('reads again when the thread asks for a re-read while the first answer waits for the cache', async () => {
    const cache = deferred<ConversationV2CacheRecord | null>();
    const { store, calls, answer } = harness(cache.promise, {
      session: RUNNING,
    });
    const started = store.start();
    await flush();
    answer.resolve();
    await flush();
    store.readWebCoreChange();
    cache.resolve(null);
    await started;
    await backoff();
    await flush();
    expect(reads(calls)).toBe(2);
    store.dispose();
  });

  it("re-reads through the thread's reader after a web core change, not the transport (CAN-6863)", async () => {
    const reads: string[] = [];
    const persistence: ConversationV2Persistence = {
      get: async () => null,
      put: async (record) => record,
      activateAccountGeneration: async () => undefined,
      uncached: () => false,
      revokeAccount: async () => undefined,
      close: () => undefined,
    };
    const transport = {
      snapshot: async () => {
        reads.push('transport');
        throw new Error('A snapshot read went to the transport');
      },
      attach: () => () => undefined,
      invalidate: () => undefined,
    };
    const store = createConversationV2Store({
      binding,
      // The fake implements what a load and a re-read use.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      transport: transport as unknown as ConversationV2Transport,
      readSnapshot: async (bound) => {
        reads.push('thread');
        return {
          binding: bound,
          value: parseConversationSnapshot(
            snapshot(String(5 + reads.length), []),
          ),
        };
      },
      persistence,
      accountKey: ACCOUNT,
      authGeneration: GENERATION,
      webCore: { session: RUNNING },
    });
    await store.start();
    store.observeWebCoreSession({ runtimeStatus: 'OPEN', activeTurnId: null });
    await backoff();
    await flush();
    expect(reads).toEqual(['thread', 'thread']);
    store.dispose();
  });

  it('reads once when the thread names its session before the load starts', async () => {
    const cache = deferred<ConversationV2CacheRecord | null>();
    const { store, calls, answer } = harness(cache.promise, {
      session: null,
    });
    store.observeWebCoreSession(RUNNING);
    const started = store.start();
    cache.resolve(null);
    answer.resolve();
    await started;
    await backoff();
    await flush();
    expect(reads(calls)).toBe(1);
    store.dispose();
  });
});

describe("a first open's account activation (CAN-6863)", () => {
  const IDENTITY = {
    accountKey: ACCOUNT,
    authGeneration: GENERATION,
    localChatId: `cloud:${CHAT}`,
    externalChatId: CHAT,
    workspaceLocalId: 'cloud:ws:ws-1',
    worktreeLocalId: `cloud:task:${CHAT}`,
  };

  /** What the chat's web core thread read: its conversation, or none. */
  interface ThreadReads {
    readonly latest?: WebCoreBindingConversation | null;
    readonly reread?: WebCoreBindingConversation | null;
    /** Pages over the web core (CAN-6924), by cursor ('' for the snapshot). */
    readonly pages?: Readonly<Record<string, unknown>>;
    /** The thread names the chat's session: the chat adopts it, and reads again when told. */
    readonly named?: boolean;
  }

  function opened(
    cached: ConversationV2CacheRecord | null = null,
    {
      rotated = false,
      thread,
      cache,
    }: {
      readonly rotated?: boolean;
      readonly thread?: ThreadReads;
      /** The page's real cache, in place of the scripted one. */
      readonly cache?: ConversationV2Persistence;
    } = {},
  ) {
    const calls: string[] = [];
    let holds = 0;
    const activation = deferred<void>();
    let fail: Error | null = null;
    let activated = false;
    let generation = 0;
    const persistence: ConversationV2Persistence = {
      // After a generation change the cache still names the previous
      // generation active, and refuses this one until it activates.
      get: async () =>
        rotated && !activated ? CONVERSATION_V2_PERSISTENCE_REVOKED : cached,
      put: async (record) => {
        calls.push(`cache write: ${record.draftText}`);
        return rotated && !activated
          ? CONVERSATION_V2_PERSISTENCE_REVOKED
          : record;
      },
      activateAccountGeneration: async () => {
        calls.push('activate');
        await activation.promise;
        calls.push('activated');
        if (fail !== null) throw fail;
        activated = true;
      },
      uncached: () => false,
      revokeAccount: async () => undefined,
      close: () => undefined,
    };
    const bind = (): ConversationBinding => ({
      ...binding,
      bindingGeneration: ++generation,
    });
    const named: { name?: (session: { sessionId: string }) => void } = {};
    const transport = {
      adopt: () => {
        calls.push('adopt');
        return bind();
      },
      discover: async (
        _chatId: string,
        beforeBind?: (metadata: {
          sessionId: string;
          protocolVersion: 2;
        }) => Promise<void>,
      ) => {
        calls.push('discover');
        await beforeBind?.({ sessionId: SESSION, protocolVersion: 2 });
        return bind();
      },
      snapshot: async (_chatId: string, bound: ConversationBinding) => {
        calls.push('snapshot read');
        return {
          binding: bound,
          value: snapshot('5', [
            message('message-network', 2, 'from the network'),
          ]),
        };
      },
      attach: () => () => undefined,
      invalidate: () => undefined,
      send: () => {
        calls.push('send');
        // Never answered: the test only needs the send to leave.
        return new Promise<never>(() => undefined);
      },
    };
    const resource = createConversationHostBindingResource({
      identity: IDENTITY,
      persistence: cache ?? persistence,
      legacyAdapter: () => {
        throw new Error('No v1 chat here');
      },
      // The fake implements what a first open uses.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      createTransport: () => transport as unknown as ConversationV2Transport,
      ...(thread === undefined
        ? {}
        : {
            // A thread that names no session yet: the chat binds over REST
            // discovery, and reads its snapshot through the thread.
            webCoreSession: {
              observe: (listener) => {
                named.name = (session) =>
                  listener({
                    ...session,
                    runtimeStatus: 'idle',
                    activeTurnId: null,
                  });
                return () => undefined;
              },
              refresh: () => undefined,
              conversation: {
                hold: () => {
                  holds += 1;
                  return () => {
                    holds -= 1;
                  };
                },
                latest: () => {
                  calls.push('thread latest');
                  return thread.latest ?? null;
                },
                reread: async () => {
                  calls.push('thread reread');
                  return thread.reread ?? null;
                },
                ...(thread.pages === undefined
                  ? {}
                  : {
                      page: async (cursor?: string) => {
                        calls.push(`web core page ${cursor ?? ''}`.trim());
                        return thread.pages?.[cursor ?? ''] ?? null;
                      },
                    }),
              },
            },
          }),
    });
    if (thread?.named === true) named.name?.({ sessionId: SESSION });
    const heldBeforeOpen = holds;
    const open = resource.open().catch((error: unknown) => error);
    return {
      resource,
      calls,
      heldBeforeOpen,
      holds: () => holds,
      open,
      succeed: () => activation.resolve(),
      refuse: (error: Error) => {
        fail = error;
        activation.resolve();
      },
    };
  }

  it('sends the first snapshot read while the account generation activates', async () => {
    const h = opened();
    await flush();
    expect(h.calls).toEqual(['discover', 'activate', 'snapshot read']);
    // Read, but nothing shown before the activation succeeds.
    expect(h.resource.getSnapshot().stateVersion).toBeNull();
    h.succeed();
    await h.open;
    await flush();
    const view = h.resource.getSnapshot();
    expect(view.hostStatus).toBe('ready');
    expect(view.stateVersion).toBe('5');
    h.resource.dispose();
  });

  it('discards the answer when the generation is revoked, and shows the chat revoked', async () => {
    const h = opened();
    await flush();
    h.refuse(new ConversationV2GenerationRevokedError());
    await h.open;
    await flush();
    const view = h.resource.getSnapshot();
    expect(view.hostStatus).toBe('revoked');
    expect(view.stateVersion).toBeNull();
    expect(view.transcript).toEqual([]);
    h.resource.dispose();
  });

  it('discards the answer when the activation fails, and shows the error', async () => {
    const h = opened();
    await flush();
    h.refuse(new Error('Unable to open the conversation cache'));
    expect(await h.open).toBeInstanceOf(Error);
    await flush();
    const view = h.resource.getSnapshot();
    expect(view.hostStatus).toBe('error');
    expect(view.stateVersion).toBeNull();
    expect(view.transcript).toEqual([]);
    h.resource.dispose();
  });

  it('opens the chat without its cache when the cache never opens, as on a busy cold first visit (CAN-6871)', async () => {
    // The fake implements what an open that never answers uses.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    const stalled = { open: () => ({}) } as unknown as IDBFactory;
    const h = opened(null, { cache: leased(stalled) });
    expect(await h.open).not.toBeInstanceOf(Error);
    await flush();
    const view = h.resource.getSnapshot();
    expect(view.hostStatus).toBe('ready');
    expect(view.stateVersion).toBe('5');
    // Nothing durable holds the send, so it stops and asks for a reload.
    h.resource.send({ content: 'Hello' });
    await flush();
    expect(h.calls).not.toContain('send');
    expect(h.resource.getSnapshot().localDeliveries[0]?.lastErrorCode).toBe(
      CONVERSATION_DELIVERY_UNSAVED,
    );
    expect(h.resource.getSnapshot().localDeliveries[0]?.input.content).toBe(
      'Hello',
    );
    h.resource.dispose();
  });

  it('keeps a failed unsaved send, fails it again on retry, and cancels it, while the cache never opens (CAN-6871)', async () => {
    // The fake implements what an open that never answers uses.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    const stalled = { open: () => ({}) } as unknown as IDBFactory;
    const h = opened(null, { cache: leased(stalled) });
    expect(await h.open).not.toBeInstanceOf(Error);
    const id = h.resource.send({ content: 'Hello' });
    const entry = () =>
      h.resource
        .getSnapshot()
        .localDeliveries.find((row) => row.clientRequestId === id);
    await until(() => entry()?.status === 'failed');
    // Only this page holds the message, so its chat keeps the binding.
    expect(holdsConversationBinding(entry())).toBe(true);
    h.resource.retry(id);
    expect(entry()?.status).not.toBe('failed');
    await until(() => entry()?.status === 'failed');
    expect(h.calls).not.toContain('send');
    h.resource.cancelDelivery(id);
    expect(entry()).toBeUndefined();
    h.resource.dispose();
  }, 10_000);

  it('reads the cache only once the new generation activates, so a rotated generation is not taken as revoked', async () => {
    const h = opened(null, { rotated: true });
    await flush();
    h.succeed();
    await h.open;
    await flush();
    const view = h.resource.getSnapshot();
    expect(view.hostStatus).toBe('ready');
    expect(view.stateVersion).toBe('5');
    h.resource.dispose();
  });

  it('keeps a draft typed during the activation and writes it once the new generation activates, without revoking the chat', async () => {
    const h = opened(null, { rotated: true });
    await flush();
    h.resource.setDraft('typed while it activates');
    // Past the store's write coalescing.
    await new Promise((resolve) => setTimeout(resolve, 300));
    // No store exists yet: the binding holds the draft, and nothing writes.
    expect(h.calls.filter((call) => call.startsWith('cache write'))).toEqual(
      [],
    );
    expect(h.resource.getSnapshot().draft).toBe('typed while it activates');
    h.succeed();
    await h.open;
    await new Promise((resolve) => setTimeout(resolve, 300));
    await flush();
    const view = h.resource.getSnapshot();
    expect(view.hostStatus).toBe('ready');
    expect(view.stateVersion).toBe('5');
    // The store it hands the draft to writes it, after the activation.
    const written = h.calls.indexOf('cache write: typed while it activates');
    expect(written).toBeGreaterThan(h.calls.indexOf('activated'));
    h.resource.dispose();
  });

  /** The REST body, as the thread's conversation carries it (CAN-6863). */
  const threadConversation = (
    sessionId: string,
    stateVersion: string,
  ): WebCoreBindingConversation => ({
    sessionId,
    value: {
      ...snapshot(stateVersion, [
        message('message-thread', 3, 'from the thread'),
      ]),
      sessionId,
    },
  });

  it("takes the first read from the web core thread's last read, with no REST read", async () => {
    const h = opened(null, {
      thread: { latest: threadConversation(SESSION, '7') },
    });
    await flush();
    h.succeed();
    await h.open;
    await flush();
    expect(h.calls).not.toContain('snapshot read');
    expect(h.calls).toContain('thread latest');
    expect(h.resource.getSnapshot().stateVersion).toBe('7');
    h.resource.dispose();
  });

  it('reads through the thread again when it has none yet, with no REST read', async () => {
    const h = opened(null, {
      thread: { latest: null, reread: threadConversation(SESSION, '8') },
    });
    await flush();
    h.succeed();
    await h.open;
    await flush();
    expect(h.calls).not.toContain('snapshot read');
    expect(h.calls).toContain('thread reread');
    expect(h.resource.getSnapshot().stateVersion).toBe('8');
    h.resource.dispose();
  });

  it('reads over REST when the thread gives none: an older server, one too large, or a failed read', async () => {
    const h = opened(null, { thread: { latest: null, reread: null } });
    await flush();
    h.succeed();
    await h.open;
    await flush();
    expect(h.calls).toContain('thread reread');
    expect(h.calls).toContain('snapshot read');
    expect(h.resource.getSnapshot().stateVersion).toBe('5');
    h.resource.dispose();
  });

  it("opens a chat too large for the thread's snapshot paged over the web core, with no REST read, and loads older pages there too (CAN-6924)", async () => {
    const h = opened(null, {
      thread: {
        latest: null,
        reread: null,
        pages: {
          '': {
            ...snapshot('9', [message('message-paged', 4, 'the newest page')]),
            hasMoreHistory: true,
            historyCursor: 'older-1',
          },
          'older-1': {
            '@type': 'agent_conversation_history_page',
            protocolVersion: 2,
            sessionId: SESSION,
            snapshotStateVersion: '9',
            messageWatermark: '1',
            eventAfter: '0',
            messages: [message('message-older', 1, 'an older page')],
            turns: [],
            hasMoreHistory: false,
            historyCursor: null,
          },
        },
      },
    });
    await flush();
    h.succeed();
    await h.open;
    await flush();
    expect(h.calls).toContain('web core page');
    expect(h.resource.getSnapshot().stateVersion).toBe('9');
    await h.resource.loadOlder();
    await flush();
    expect(h.calls).toContain('web core page older-1');
    expect(h.calls).not.toContain('snapshot read');
    expect(JSON.stringify(h.resource.getSnapshot().transcript)).toContain(
      'an older page',
    );
    h.resource.dispose();
  });

  it('pages back every row a capped snapshot leaves between it and the cached window (CAN-6924)', async () => {
    const row = (seq: number) => message(`message-${seq}`, seq, `row ${seq}`);
    const older = (rows: readonly number[], historyCursor: string | null) => ({
      '@type': 'agent_conversation_history_page',
      protocolVersion: 2,
      sessionId: SESSION,
      snapshotStateVersion: '9',
      messageWatermark: String(rows[0]),
      eventAfter: '0',
      messages: rows.map(row),
      turns: [],
      hasMoreHistory: historyCursor !== null,
      historyCursor,
    });
    const h = opened(
      {
        accountKey: ACCOUNT,
        authGeneration: GENERATION,
        chatId: CHAT,
        // An earlier visit's window: rows 1 to 4.
        state: reduceConversationV2(initialConversationV2State(binding), {
          type: 'snapshot.install',
          binding,
          snapshot: parseConversationSnapshot(
            snapshot('3', [1, 2, 3, 4].map(row)),
          ),
        }),
        draftText: '',
        updatedAtMs: 1,
      },
      {
        thread: {
          latest: null,
          reread: null,
          pages: {
            // Capped to two rows: 5 and 6 lie between it and the cache.
            '': {
              ...snapshot('9', [7, 8].map(row)),
              hasMoreHistory: true,
              historyCursor: 'older-1',
            },
            'older-1': older([5, 6], 'older-2'),
            'older-2': older([3, 4], 'older-3'),
            'older-3': older([1, 2], null),
          },
        },
      },
    );
    await flush();
    h.succeed();
    await h.open;
    await flush();
    for (let page = 0; page < 3; page += 1) {
      await h.resource.loadOlder();
      await flush();
    }
    const transcript = JSON.stringify(h.resource.getSnapshot().transcript);
    for (let seq = 1; seq <= 8; seq += 1)
      expect(transcript).toContain(`row ${seq}`);
    h.resource.dispose();
  });

  // Two turns, each a prompt (odd rows) and its reply.
  const row = (seq: number) => ({
    ...message(`message-${seq}`, seq, `row ${seq}`),
    role: seq % 2 === 1 ? 'USER' : 'ASSISTANT',
    turnId: `turn-${Math.ceil(seq / 2)}`,
  });
  const turn = (n: number) => ({
    turnId: `turn-${n}`,
    queueOrder: String(n),
    clientRequestId: `request-turn-${n}`,
    userMessageId: `message-${2 * n - 1}`,
    inferenceRunId: `run-${n}`,
    assistantMessageId: `message-${2 * n}`,
    status: 'COMPLETED',
  });
  const older = (
    rows: readonly number[],
    turns: readonly number[],
    historyCursor: string | null,
  ) => ({
    '@type': 'agent_conversation_history_page',
    protocolVersion: 2,
    sessionId: SESSION,
    snapshotStateVersion: '9',
    messageWatermark: String(rows[0]),
    eventAfter: '0',
    messages: rows.map(row),
    turns: turns.map(turn),
    hasMoreHistory: historyCursor !== null,
    historyCursor,
  });
  /** Snapshot pages capped to one message: the last reply, without its prompt. */
  const cappedPages = {
    '': {
      ...snapshot('9', []),
      messages: [row(4)],
      turns: [turn(2)],
      hasMoreHistory: true,
      historyCursor: 'older-1',
    },
    'older-1': older([3], [2], 'older-2'),
    'older-2': older([1, 2], [1], null),
  };
  /** Rows 1 to 4 each show once, in order. */
  const expectEveryRowOnce = (transcript: string): void => {
    const at = [1, 2, 3, 4].map((seq) => transcript.indexOf(`row ${seq}`));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    // One canonical message per id.
    for (let seq = 1; seq <= 4; seq += 1)
      expect(transcript.split(`"id":"message-${seq}",`)).toHaveLength(2);
  };

  it('pages back the prompt a capped snapshot splits from its cached reply, then every earlier row once (CAN-6924)', async () => {
    const h = opened(
      {
        accountKey: ACCOUNT,
        authGeneration: GENERATION,
        chatId: CHAT,
        state: reduceConversationV2(initialConversationV2State(binding), {
          type: 'snapshot.install',
          binding,
          snapshot: parseConversationSnapshot({
            ...snapshot('3', []),
            messages: [1, 2, 3, 4].map(row),
            turns: [1, 2].map(turn),
          }),
        }),
        draftText: '',
        updatedAtMs: 1,
      },
      { thread: { latest: null, reread: null, pages: cappedPages } },
    );
    await flush();
    h.succeed();
    await h.open;
    await flush();
    for (let page = 0; page < 2; page += 1) {
      await h.resource.loadOlder();
      await flush();
    }
    expectEveryRowOnce(JSON.stringify(h.resource.getSnapshot().transcript));
    h.resource.dispose();
  });

  /** Each id shows once, in this order. */
  const expectInOrderOnce = (transcript: string, ids: readonly string[]) => {
    const at = ids.map((id) => transcript.indexOf(`"id":"${id}",`));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    for (const id of ids)
      expect(transcript.split(`"id":"${id}",`)).toHaveLength(2);
  };
  /** A chat bound to the session its thread names, read over web core pages. */
  const adopted = async (pages: Readonly<Record<string, unknown>>) => {
    const h = opened(null, {
      thread: { latest: null, reread: null, pages, named: true },
    });
    await flush();
    h.succeed();
    await h.open;
    await flush();
    return h;
  };
  /** An earlier session's row. */
  const earlier = (id: string, seq: number, role: string) => ({
    ...message(id, seq, id),
    role,
    turnId: 'turn-prior',
    historySegment: -1,
  });
  const priorTurn = {
    ...turn(1),
    turnId: 'turn-prior',
    userMessageId: 'prior-prompt',
    assistantMessageId: 'prior-reply',
    historySegment: -1,
  };

  it("keeps a prompt Load older restored when the same capped window, ending an earlier session's turn, is read again at its version (CAN-6924)", async () => {
    const h = await adopted({
      '': {
        ...snapshot('9', []),
        messages: [
          earlier('prior-reply', 2, 'ASSISTANT'),
          message('current', 1, 'current'),
        ],
        turns: [priorTurn],
        hasMoreHistory: true,
        historyCursor: 'prior-page',
      },
      'prior-page': {
        ...older([], [], null),
        messageWatermark: '1',
        messages: [earlier('prior-prompt', 1, 'USER')],
        turns: [priorTurn],
      },
    });
    await h.resource.loadOlder();
    await flush();
    // The thread reports a change; the same capped window comes back at its version.
    h.resource.readWebCoreSnapshot?.();
    await flush();
    expect(h.calls.filter((call) => call === 'web core page')).toHaveLength(2);
    expectInOrderOnce(JSON.stringify(h.resource.getSnapshot().transcript), [
      'prior-prompt',
      'prior-reply',
      'current',
    ]);
    h.resource.dispose();
  });

  it("keeps every row when the same version is read again with a wider window that reaches an earlier session's (CAN-6924)", async () => {
    const pages: Record<string, unknown> = { ...cappedPages };
    // Version 9 capped to its last reply, with Load older left.
    const h = await adopted(pages);
    // Version 9 again, wider: every row, and an earlier session's before them.
    pages[''] = {
      ...snapshot('9', []),
      messages: [
        { ...message('prior', 1, 'prior'), historySegment: -1 },
        ...[1, 2, 3, 4].map(row),
      ],
      turns: [1, 2].map(turn),
    };
    h.resource.readWebCoreSnapshot?.();
    await flush();
    expectInOrderOnce(JSON.stringify(h.resource.getSnapshot().transcript), [
      'prior',
      'message-1',
      'message-2',
      'message-3',
      'message-4',
    ]);
    // Nothing is left to load, and nothing was lost.
    await h.resource.loadOlder();
    await flush();
    expectInOrderOnce(JSON.stringify(h.resource.getSnapshot().transcript), [
      'prior',
      'message-1',
      'message-2',
      'message-3',
      'message-4',
    ]);
    h.resource.dispose();
  });

  /** Version 9 capped beside an open prompt, with completed rows on both sides. */
  const openPromptPages = {
    '': {
      ...snapshot('9', []),
      messages: [
        {
          ...message('queued', 2, 'queued'),
          role: 'USER',
          turnId: 'turn-queued',
        },
        message('done-5', 5, 'done 5'),
      ],
      turns: [
        {
          turnId: 'turn-queued',
          queueOrder: '1',
          clientRequestId: 'request-queued',
          userMessageId: 'queued',
          inferenceRunId: null,
          assistantMessageId: null,
          status: 'QUEUED',
        },
      ],
      pendingTurnCount: 1,
      hasMoreHistory: true,
      historyCursor: 'older-1',
    },
    'older-1': {
      ...older([], [], null),
      messageWatermark: '1',
      messages: [
        message('done-1', 1, 'done 1'),
        message('done-4', 4, 'done 4'),
      ],
    },
  };

  it('brings back with Load older every completed row on both sides of an open prompt (CAN-6924)', async () => {
    const h = opened(null, {
      thread: { latest: null, reread: null, pages: openPromptPages },
    });
    await flush();
    h.succeed();
    await h.open;
    await flush();
    await h.resource.loadOlder();
    await flush();
    expectInOrderOnce(JSON.stringify(h.resource.getSnapshot().transcript), [
      'done-1',
      'done-4',
      'done-5',
    ]);
    h.resource.dispose();
  });

  it('keeps every completed row reachable when a chat loaded across an open prompt reopens from its cache at the same version (CAN-6924)', async () => {
    // One page's real cache, kept across both visits.
    const shared = createSharedConversationV2Persistence(() =>
      createConversationV2Persistence({ indexedDB: undefined }),
    );
    const held = shared.lease();
    held.acquire();
    const visit = async () => {
      const cache = shared.lease();
      cache.acquire();
      const h = opened(null, {
        cache,
        thread: { latest: null, reread: null, pages: openPromptPages },
      });
      await flush();
      h.succeed();
      await h.open;
      await flush();
      return h;
    };
    const first = await visit();
    await first.resource.loadOlder();
    await flush();
    first.resource.dispose();
    await flush();
    // Reopened from the cache, then the same version is installed over it.
    const second = await visit();
    await second.resource.loadOlder();
    await flush();
    expectInOrderOnce(
      JSON.stringify(second.resource.getSnapshot().transcript),
      ['done-1', 'done-4', 'done-5'],
    );
    second.resource.dispose();
    held.close();
  });

  it("clears an earlier session's tools-unavailable notice when the same version is read again with its tool details (CAN-6924)", async () => {
    const window = (toolsMissing: boolean) => ({
      ...snapshot('9', []),
      messages: [
        {
          ...earlier('prior-reply', 2, 'ASSISTANT'),
          ...(toolsMissing ? { historyToolActivityIncomplete: true } : {}),
        },
        message('current', 1, 'current'),
      ],
      turns: [priorTurn],
    });
    const pages: Record<string, unknown> = { '': window(true) };
    const h = await adopted(pages);
    const transcript = () =>
      JSON.stringify(h.resource.getSnapshot().transcript);
    expect(transcript()).toContain('history-tools-unavailable');
    // The same version again, its earlier session's tool details read.
    pages[''] = window(false);
    h.resource.readWebCoreSnapshot?.();
    await flush();
    expect(transcript()).not.toContain('history-tools-unavailable');
    expectInOrderOnce(transcript(), ['prior-reply', 'current']);
    h.resource.dispose();
  });

  it("keeps a capped snapshot's cursor through the cache when the cached rows of the same version do not connect to it (CAN-6924)", async () => {
    // One page's real cache, kept across three visits.
    const shared = createSharedConversationV2Persistence(() =>
      createConversationV2Persistence({ indexedDB: undefined }),
    );
    // Held for the whole page, so the cache outlives each visit's binding.
    const held = shared.lease();
    held.acquire();
    const visit = async (pages: Readonly<Record<string, unknown>>) => {
      const cache = shared.lease();
      cache.acquire();
      const h = opened(null, {
        cache,
        thread: { latest: null, reread: null, pages },
      });
      await flush();
      h.succeed();
      await h.open;
      await flush();
      return h;
    };
    // The first visit caches every row of version 9, with no more history.
    const first = await visit({
      '': {
        ...snapshot('9', []),
        messages: [1, 2, 3, 4].map(row),
        turns: [1, 2].map(turn),
      },
    });
    first.resource.dispose();
    await flush();
    // The next gets version 9 capped to the last reply, and caches it.
    const second = await visit(cappedPages);
    second.resource.dispose();
    await flush();
    // A reopen pages every row back from the cache.
    const third = await visit(cappedPages);
    for (let page = 0; page < 2; page += 1) {
      await third.resource.loadOlder();
      await flush();
    }
    expectEveryRowOnce(JSON.stringify(third.resource.getSnapshot().transcript));
    third.resource.dispose();
    held.close();
  });

  it('reads a page over REST when the web core gives none: one message over its ceiling, or an older server (CAN-6924)', async () => {
    const h = opened(null, {
      thread: { latest: null, reread: null, pages: {} },
    });
    await flush();
    h.succeed();
    await h.open;
    await flush();
    expect(h.calls).toContain('web core page');
    expect(h.calls).toContain('snapshot read');
    expect(h.resource.getSnapshot().stateVersion).toBe('5');
    h.resource.dispose();
  });

  it("reads over REST when the thread's conversation is another session's", async () => {
    const h = opened(null, {
      thread: {
        latest: threadConversation('session-other', '7'),
        reread: threadConversation('session-other', '7'),
      },
    });
    await flush();
    h.succeed();
    await h.open;
    await flush();
    expect(h.calls).toContain('snapshot read');
    expect(h.resource.getSnapshot().stateVersion).toBe('5');
    h.resource.dispose();
  });

  // React may construct a binding and drop it (Strict Mode, a dropped
  // render): only an opened one asks the thread for the conversation.
  it('asks the thread for the conversation only once opened, and lets go on dispose', async () => {
    const h = opened(null, {
      thread: { latest: threadConversation(SESSION, '7') },
    });
    expect(h.heldBeforeOpen).toBe(0);
    await flush();
    expect(h.holds()).toBe(1);
    h.succeed();
    await h.open;
    h.resource.dispose();
    expect(h.holds()).toBe(0);
  });

  it('discards a thread read too when the activation is refused', async () => {
    const h = opened(null, {
      thread: { latest: threadConversation(SESSION, '7') },
    });
    await flush();
    h.refuse(new ConversationV2GenerationRevokedError());
    await h.open;
    await flush();
    expect(h.resource.getSnapshot().hostStatus).toBe('revoked');
    expect(h.resource.getSnapshot().stateVersion).toBeNull();
    h.resource.dispose();
  });

  it('shows no cached transcript before the activation succeeds, nor after it is refused', async () => {
    const h = opened(cachedRecord());
    await flush();
    expect(h.resource.getSnapshot().stateVersion).toBeNull();
    expect(h.resource.getSnapshot().transcript).toEqual([]);
    h.refuse(new ConversationV2GenerationRevokedError());
    await h.open;
    await flush();
    expect(h.resource.getSnapshot().hostStatus).toBe('revoked');
    expect(h.resource.getSnapshot().transcript).toEqual([]);
    h.resource.dispose();
  });
});

describe('one persistence per page (CAN-6863)', () => {
  function underlying() {
    const calls: string[] = [];
    const revoked = new Set<string>();
    let closed = 0;
    let failNextActivation = false;
    const persistence: ConversationV2Persistence = {
      get: async (accountKey, authGeneration) =>
        revoked.has(`${accountKey}/${authGeneration}`)
          ? CONVERSATION_V2_PERSISTENCE_REVOKED
          : null,
      put: async (record) => record,
      activateAccountGeneration: async (accountKey, authGeneration) => {
        calls.push(`activate ${accountKey}/${authGeneration}`);
        if (failNextActivation) {
          failNextActivation = false;
          throw new Error('The cache could not be opened');
        }
        if (revoked.has(`${accountKey}/${authGeneration}`))
          throw new ConversationV2GenerationRevokedError();
      },
      uncached: () => false,
      revokeAccount: async (accountKey, authGeneration) => {
        revoked.add(`${accountKey}/${authGeneration}`);
      },
      close: () => {
        closed += 1;
      },
    };
    return {
      persistence,
      calls,
      /** Another tab, or the account lifecycle, revoked it in the database. */
      revokeElsewhere: (accountKey: string, authGeneration: string) =>
        revoked.add(`${accountKey}/${authGeneration}`),
      failNextActivation: () => {
        failNextActivation = true;
      },
      closed: () => closed,
    };
  }

  function shared() {
    const made: ReturnType<typeof underlying>[] = [];
    const page = createSharedConversationV2Persistence(() => {
      const next = underlying();
      made.push(next);
      return next.persistence;
    });
    return { page, made };
  }

  /** A binding's lease, once its commit-phase effect has taken it. */
  const taken = (page: ReturnType<typeof shared>['page']) => {
    const lease = page.lease();
    lease.acquire();
    return lease;
  };

  it("activates an account generation once for every chat's binding", async () => {
    const { page, made } = shared();
    const first = taken(page);
    const second = taken(page);
    await Promise.all([
      first.activateAccountGeneration(ACCOUNT, GENERATION),
      second.activateAccountGeneration(ACCOUNT, GENERATION),
    ]);
    await second.activateAccountGeneration(ACCOUNT, GENERATION);
    expect(made).toHaveLength(1);
    expect(made[0]?.calls).toEqual([`activate ${ACCOUNT}/${GENERATION}`]);
  });

  it('activates again for another account generation, and again on the way back', async () => {
    const { page, made } = shared();
    const lease = taken(page);
    await lease.activateAccountGeneration(ACCOUNT, GENERATION);
    await lease.activateAccountGeneration(ACCOUNT, 'generation-2');
    await lease.activateAccountGeneration('account-2', GENERATION);
    await lease.activateAccountGeneration(ACCOUNT, GENERATION);
    expect(made[0]?.calls).toEqual([
      `activate ${ACCOUNT}/${GENERATION}`,
      `activate ${ACCOUNT}/generation-2`,
      `activate account-2/${GENERATION}`,
      `activate ${ACCOUNT}/${GENERATION}`,
    ]);
  });

  it('refuses a generation revoked after it activated', async () => {
    const { page } = shared();
    const binding = taken(page);
    const lifecycle = taken(page);
    await binding.activateAccountGeneration(ACCOUNT, GENERATION);
    await lifecycle.revokeAccount(ACCOUNT, GENERATION);
    await expect(
      binding.activateAccountGeneration(ACCOUNT, GENERATION),
    ).rejects.toBeInstanceOf(ConversationV2GenerationRevokedError);
  });

  it('refuses a generation another tab revoked, once a cache read sees it', async () => {
    const { page, made } = shared();
    const lease = taken(page);
    await lease.activateAccountGeneration(ACCOUNT, GENERATION);
    made[0]?.revokeElsewhere(ACCOUNT, GENERATION);
    await expect(lease.get(ACCOUNT, GENERATION, CHAT)).resolves.toBe(
      CONVERSATION_V2_PERSISTENCE_REVOKED,
    );
    await expect(
      lease.activateAccountGeneration(ACCOUNT, GENERATION),
    ).rejects.toBeInstanceOf(ConversationV2GenerationRevokedError);
  });

  it('activates again after an activation failed', async () => {
    const { page, made } = shared();
    const lease = taken(page);
    made[0]?.failNextActivation();
    await expect(
      lease.activateAccountGeneration(ACCOUNT, GENERATION),
    ).rejects.toThrow('The cache could not be opened');
    await lease.activateAccountGeneration(ACCOUNT, GENERATION);
    expect(made[0]?.calls).toHaveLength(2);
  });

  it('closes the database once the last binding lets go, and opens a fresh one after', async () => {
    const { page, made } = shared();
    const first = taken(page);
    const second = taken(page);
    first.close();
    first.close();
    expect(made[0]?.closed()).toBe(0);
    second.close();
    expect(made[0]?.closed()).toBe(1);
    const next = taken(page);
    await next.activateAccountGeneration(ACCOUNT, GENERATION);
    expect(made).toHaveLength(2);
    expect(made[1]?.calls).toEqual([`activate ${ACCOUNT}/${GENERATION}`]);
  });

  // React may drop a render's memoized lease (Strict Mode runs it twice), so
  // a lease counts only once its binding's effect takes it.
  it('counts a lease only once it is taken, so a dropped one never keeps the database open', async () => {
    const { page, made } = shared();
    page.lease();
    const kept = page.lease();
    kept.acquire();
    kept.acquire();
    kept.close();
    expect(made).toHaveLength(1);
    expect(made[0]?.closed()).toBe(1);
  });

  it('refuses a lease used before it is taken', async () => {
    const { page, made } = shared();
    const lease = page.lease();
    await expect(
      lease.activateAccountGeneration(ACCOUNT, GENERATION),
    ).rejects.toThrow('before its lease was taken');
    await expect(lease.get(ACCOUNT, GENERATION, CHAT)).rejects.toThrow(
      'before its lease was taken',
    );
    expect(made).toHaveLength(0);
  });
});

// CAN-6744: the chat list names each chat's protocol and session, so a first
// open of a chat it names v2 sends no REST discovery read. The first snapshot
// read confirms it against Core: a protocol mismatch there falls back to REST
// discovery.
describe('a first open of a chat the list names v2 (CAN-6744)', () => {
  function listed(
    listedSession: string | undefined,
    {
      mismatch = false,
      discovered = 2,
      unavailableFirst = false,
      listedVersion = 2,
    }: {
      readonly mismatch?: boolean;
      readonly discovered?: 1 | 2;
      /** The first read fails with a retryable 503. */
      readonly unavailableFirst?: boolean;
      /** The protocol the listing names for `listedSession`. */
      readonly listedVersion?: 1 | 2;
    } = {},
  ) {
    const calls: string[] = [];
    let generation = 0;
    let refuseFirstRead = mismatch;
    let failFirstRead = unavailableFirst;
    const persistence: ConversationV2Persistence = {
      get: async () => null,
      put: async (record) => record,
      activateAccountGeneration: async () => {
        calls.push('activate');
      },
      uncached: () => false,
      revokeAccount: async () => undefined,
      close: () => undefined,
    };
    const bind = (sessionId: string): ConversationBinding => ({
      ...binding,
      sessionId,
      bindingGeneration: ++generation,
    });
    const transport = {
      adopt: (
        _chatId: string,
        metadata: { sessionId: string; protocolVersion: 2 },
      ) => {
        calls.push(`adopt ${metadata.sessionId}`);
        return bind(metadata.sessionId);
      },
      bind: (
        _chatId: string,
        metadata: { sessionId: string; protocolVersion: 1 | 2 },
      ): ConversationBinding => {
        calls.push(`bind v${metadata.protocolVersion} ${metadata.sessionId}`);
        return metadata.protocolVersion === 2
          ? bind(metadata.sessionId)
          : {
              ...bind(metadata.sessionId),
              protocolVersion: 1,
              adapter: 'legacy',
            };
      },
      discover: async (
        _chatId: string,
        beforeBind?: (metadata: {
          sessionId: string;
          protocolVersion: 2;
        }) => Promise<void>,
      ) => {
        calls.push('discover');
        if (discovered === 1) {
          return {
            ...bind(SESSION),
            protocolVersion: 1,
            adapter: 'legacy',
          } satisfies ConversationBinding;
        }
        await beforeBind?.({ sessionId: SESSION, protocolVersion: 2 });
        return bind(SESSION);
      },
      snapshot: async (_chatId: string, bound: ConversationBinding) => {
        calls.push('snapshot read');
        if (failFirstRead) {
          failFirstRead = false;
          throw new ConversationTransportError('Service unavailable', {
            status: 503,
            retryable: true,
          });
        }
        if (refuseFirstRead) {
          refuseFirstRead = false;
          throw new ConversationTransportError(
            'Conversation protocol v2 is not active for this session',
            { status: 409, code: 'AGENT_CONVERSATION_PROTOCOL_MISMATCH' },
          );
        }
        // The chat is on SESSION now: a read bound to another session answers
        // for SESSION, which the transport refuses as stale.
        if (bound.sessionId !== SESSION)
          throw new ConversationTransportError(
            'Conversation response does not match its binding',
            { stale: true },
          );
        return {
          binding: bound,
          value: snapshot('5', [
            message('message-network', 2, 'from the network'),
          ]),
        };
      },
      attach: () => () => undefined,
      invalidate: () => undefined,
    };
    const resource = createConversationHostBindingResource({
      identity: {
        accountKey: ACCOUNT,
        authGeneration: GENERATION,
        localChatId: `cloud:${CHAT}`,
        externalChatId: CHAT,
        workspaceLocalId: 'cloud:ws:ws-1',
        worktreeLocalId: `cloud:task:${CHAT}`,
      },
      persistence,
      // A v1 chat's adapter only reports itself ready; the page renders its
      // transcript from the bootstrap read.
      legacyAdapter: (context) => {
        calls.push('v1 adapter');
        // The fake implements what binding a v1 chat uses.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
        return {
          protocolVersion: 1,
          start: async () => undefined,
          getSnapshot: () => ({
            ...emptyView,
            hostStatus: 'ready',
            binding: {
              ...context.identity,
              coreSessionId: context.binding.sessionId,
              protocolVersion: 1,
              bindingGeneration: context.binding.bindingGeneration,
            },
          }),
          subscribe: () => () => undefined,
          setDraft: () => undefined,
          getDraft: () => '',
          quarantinedForHandover: () => [],
          revokeAccount: async () => undefined,
          dispose: () => undefined,
        } as unknown as ConversationHostAdapter;
      },
      listedSession: () =>
        listedSession === undefined
          ? undefined
          : { sessionId: listedSession, protocolVersion: listedVersion },
      onListedV2Refused: () => calls.push('listed v2 refused'),
      // The fake implements what a first open uses.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      createTransport: () => transport as unknown as ConversationV2Transport,
    });
    const emptyView = resource.getSnapshot();
    return { resource, calls, open: resource.open().catch((error) => error) };
  }

  it('binds the session the list names, with no discovery read', async () => {
    const h = listed(SESSION);
    await h.open;
    await flush();
    expect(h.calls).toEqual(['activate', `adopt ${SESSION}`, 'snapshot read']);
    const view = h.resource.getSnapshot();
    expect(view.hostStatus).toBe('ready');
    expect(view.stateVersion).toBe('5');
    h.resource.dispose();
  });

  it('discovers over REST when the first read finds the session is not v2 (409)', async () => {
    const h = listed(SESSION, { mismatch: true });
    await h.open;
    await flush();
    expect(h.calls.slice(0, 3)).toEqual([
      'activate',
      `adopt ${SESSION}`,
      'snapshot read',
    ]);
    expect(h.calls).toContain('discover');
    // Discovery's answer is the binding now, and it reads again.
    expect(h.calls.indexOf('discover')).toBeGreaterThan(2);
    const view = h.resource.getSnapshot();
    expect(view.hostStatus).toBe('ready');
    expect(view.stateVersion).toBe('5');
    h.resource.dispose();
  });

  it('discovers over REST when the listed session was replaced before the chat opened', async () => {
    // Continued in another tab after the list loaded: the list still names
    // the earlier session.
    const h = listed('session-before-continue');
    await h.open;
    await flush();
    expect(h.calls.slice(0, 3)).toEqual([
      'activate',
      'adopt session-before-continue',
      'snapshot read',
    ]);
    expect(h.calls.indexOf('discover')).toBeGreaterThan(2);
    const view = h.resource.getSnapshot();
    expect(view.hostStatus).toBe('ready');
    expect(view.binding?.coreSessionId).toBe(SESSION);
    expect(view.stateVersion).toBe('5');
    h.resource.dispose();
  });

  it('discovers once when a retry, not the first read, finds the listed session was replaced', async () => {
    const h = listed('session-before-continue', { unavailableFirst: true });
    await h.open;
    // Past the store's first snapshot retry backoff (250 ms).
    await new Promise((resolve) => setTimeout(resolve, 400));
    await flush();
    expect(h.calls.filter((call) => call === 'discover')).toHaveLength(1);
    const view = h.resource.getSnapshot();
    expect(view.hostStatus).toBe('ready');
    expect(view.binding?.coreSessionId).toBe(SESSION);
    expect(view.stateVersion).toBe('5');
    h.resource.dispose();
  });

  it('tells the page when Core finds a chat the list names v2 is v1, so it loads its v1 transcript', async () => {
    const h = listed(SESSION, { mismatch: true, discovered: 1 });
    await h.open;
    await flush();
    const discover = h.calls.indexOf('discover');
    expect(discover).toBeGreaterThan(2);
    expect(h.calls.slice(discover)).toEqual([
      'discover',
      'v1 adapter',
      'listed v2 refused',
    ]);
    expect(h.resource.getSnapshot().binding?.protocolVersion).toBe(1);
    h.resource.dispose();
  });

  it('tells the page nothing when rediscovery finds the chat is v2 after all', async () => {
    for (const h of [
      listed(SESSION, { mismatch: true }),
      listed('session-before-continue'),
    ]) {
      await h.open;
      await flush();
      expect(h.calls).toContain('discover');
      expect(h.calls).not.toContain('listed v2 refused');
      h.resource.dispose();
    }
  });

  it('binds a session the list names v1 as v1, with no discovery read', async () => {
    const h = listed('session-v1', { listedVersion: 1 });
    await h.open;
    await flush();
    expect(h.calls).toEqual(['bind v1 session-v1', 'v1 adapter']);
    expect(h.resource.getSnapshot().binding?.protocolVersion).toBe(1);
    h.resource.dispose();
  });

  it('discovers as before when the list names no v2 session', async () => {
    const h = listed(undefined);
    await h.open;
    await flush();
    expect(h.calls).toEqual(['discover', 'activate', 'snapshot read']);
    h.resource.dispose();
  });
});

// CAN-7196 pin: a queued edit hold is a lease Core keeps once per turn and
// client key, so its bounded acquire retry stays (SWAN, 17 Nov). Every
// attempt carries the hold's one key, so unanswered attempts never make a
// second hold, and it gives up after three, with backoff between them.
describe("a queued edit hold's acquire after unanswered attempts (CAN-7196)", () => {
  const TURN = '77777777-7777-4777-8777-777777777777';
  const HOLD = '88888888-8888-4888-8888-888888888888';

  function holdHarness(answerOn: number | null) {
    const keys: string[] = [];
    const startedAt: number[] = [];
    /** Core's holds, one per turn and client key. */
    const holds = new Map<string, string>();
    const persistence: ConversationV2Persistence = {
      get: async () => null,
      put: async (record) => record,
      activateAccountGeneration: async () => undefined,
      uncached: () => false,
      revokeAccount: async () => undefined,
      close: () => undefined,
    };
    const transport = {
      snapshot: async (_chatId: string, bound: ConversationBinding) => ({
        binding: bound,
        value: {
          ...snapshot('5', []),
          capabilities: { queuedEditHold: true },
        },
      }),
      attach: () => () => undefined,
      invalidate: () => undefined,
    };
    const store = createConversationV2Store({
      binding,
      // The fake implements what a load uses; holds go through the route.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      transport: transport as unknown as ConversationV2Transport,
      persistence,
      accountKey: ACCOUNT,
      authGeneration: GENERATION,
      queueRoute: {
        send: () => null,
        command: () => null,
        releaseHold: () => Promise.resolve(),
        editHold: async ({ input }) => {
          if (input.operation !== 'acquire') throw new Error('acquire only');
          keys.push(input.clientKey);
          startedAt.push(Date.now());
          // Core applies each attempt; only the answer may be lost.
          holds.set(`${TURN}:${input.clientKey}`, HOLD);
          if (keys.length !== answerOn)
            throw new ConversationTransportError('The answer was lost.', {
              uncertain: true,
              retryable: true,
            });
          const now = Date.now();
          return {
            protocolVersion: 2 as const,
            sessionId: SESSION,
            turnId: TURN,
            holdId: HOLD,
            serverTime: new Date(now).toISOString(),
            expiresAt: new Date(now + 30_000).toISOString(),
          };
        },
      },
    });
    return { store, keys, startedAt, holds };
  }

  it('retries under the one key with backoff, leaving one hold', async () => {
    const { store, keys, startedAt, holds } = holdHarness(3);
    await store.start();
    const hold = store.createEditHold(TURN, () => undefined);
    await hold.acquire();
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(holds.size).toBe(1);
    const [first = 0, second = 0, third = 0] = startedAt;
    expect(second - first).toBeGreaterThanOrEqual(240);
    expect(third - second).toBeGreaterThanOrEqual(740);
    hold.dispose();
    store.dispose();
  });

  it('gives up after three unanswered attempts', async () => {
    const { store, keys, holds } = holdHarness(null);
    await store.start();
    const hold = store.createEditHold(TURN, () => undefined);
    await expect(hold.acquire()).rejects.toBeInstanceOf(
      ConversationTransportError,
    );
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(holds.size).toBe(1);
    store.dispose();
  });
});
