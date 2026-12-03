import { createChatStore, type ChatStoreState } from '@canopy/app-state';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import { webCoreChatScope } from '@/components/chat/web-core-cloud-chat-thread';
import type {
  CanopyCoreRelayLikeReply,
  CoreCoworkStream,
} from '@canopy/app-state/core-cowork';
import {
  closeAllWebCoreCloudChatThreads,
  keepWebCoreCloudChatThread,
  noteWebCoreCloudChatAutoRouting,
  observeWebCoreCloudChatAgentTasks,
  observeWebCoreCloudChatApprovals,
  observeWebCoreCloudChatNotFound,
  observeWebCoreCloudChatQuestions,
  observeWebCoreCloudChatRunning,
  observeWebCoreCloudChatSession,
  peekWebCoreCloudChatThread,
  pinWebCoreCloudChatThread,
  rebindWebCoreCloudChatThread,
  revokeWebCoreCloudChatThread,
  projectWebCoreCloudChatMessages,
  releaseUnscopedWebCoreCloudChatThreads,
  retainWebCoreCloudChatThread,
  stopWebCoreCloudChatThread,
  subscribeWebCoreCloudChatThreads,
  WEB_CORE_CLOUD_CHAT_THREAD_LIMIT,
} from '../cloud-chat-threads';
import type {
  WebCoreConnection,
  WebCoreConnectionSnapshot,
} from '../web-core-connection';

// CAN-6092: an open cloud chat reads its transcript through the web core
// connection into the page's chat store, re-reads on every new connection
// generation, and keeps nothing once the connection is offline. Only shown
// panes bind, so the LRU evicts hidden ones and tells them to fall back.

const target = {
  key: 'cloud:chat-1',
  workspaceId: 'ws-1',
  worktreeId: 'chat-1',
  chatId: 'chat-1',
};

const ok = (value: unknown): CanopyCoreRelayLikeReply => ({ ok: true, value });

/** A stream that stays open until closed. */
function quietStream(): CoreCoworkStream {
  let end = (): void => {};
  const ended = new Promise<{ done: true }>((resolve) => {
    end = () => resolve({ done: true });
  });
  return { next: () => ended, close: () => Promise.resolve(end()) };
}

function fakeConnection({
  activeTurnId,
  cancel = ok({ state: 'running' }),
}: {
  /** The running turn the snapshot reports, if any. */
  readonly activeTurnId?: string;
  readonly cancel?: CanopyCoreRelayLikeReply;
} = {}): WebCoreConnection & {
  readonly methods: string[];
  readonly calls: { method: string; params: unknown }[];
  set(next: Partial<WebCoreConnectionSnapshot>): void;
} {
  let snapshot: WebCoreConnectionSnapshot = {
    state: 'online',
    authorityId: 'authority',
    generation: 1,
    error: null,
  };
  const methods: string[] = [];
  const calls: { method: string; params: unknown }[] = [];
  const listeners = new Set<() => void>();
  return {
    methods,
    calls,
    set: (next) => {
      snapshot = { ...snapshot, ...next };
      for (const listener of listeners) listener();
    },
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    signal: new AbortController().signal,
    close: () => Promise.resolve(),
    invoker: {
      request: (method, params) => {
        methods.push(method);
        calls.push({ method, params });
        if (method === 'core.chat.turn.cancel') return Promise.resolve(cancel);
        if (method === 'core.chat.snapshot.get')
          return Promise.resolve(
            ok({
              workspaceId: 'ws-1',
              worktreeId: 'chat-1',
              revision: 3,
              eventsCursor: { daemonEpoch: 'e1', sequence: 3 },
              tabs: { activeTabId: 'chat-1', items: [] },
              archives: [],
              runtimeByChatId: {
                'chat-1': {
                  status: 'streaming',
                  queuedMessageIds: [],
                  ...(activeTurnId === undefined ? {} : { activeTurnId }),
                },
              },
              queue: [],
            }),
          );
        return Promise.resolve(
          ok({
            messages: [
              {
                id: 'm1',
                role: 'assistant',
                timestamp: 1_000,
                blocks: [{ type: 'text', text: 'From the web core' }],
              },
            ],
            totalMessages: 1,
            transcriptRevision: 1,
          }),
        );
      },
      openStream: (method) => {
        methods.push(method);
        return Promise.resolve(quietStream());
      },
    },
  };
}

function fakeStore(): {
  readonly store: { getState(): ChatStoreState };
  readonly hydrate: jest.Mock;
  readonly reset: jest.Mock;
  readonly release: jest.Mock;
} {
  const hydrate = jest.fn();
  const reset = jest.fn();
  const release = jest.fn();
  // Every chat has an entry, as a pane's host hydrate leaves one.
  const threads = new Proxy(
    {},
    { get: () => ({ messages: [], turnActive: false }) },
  );
  const state = {
    hydrate,
    reset,
    threads,
    claimTranscript: jest.fn(),
    releaseTranscript: release,
  };
  return {
    store: { getState: () => state as unknown as ChatStoreState },
    hydrate,
    reset,
    release,
  };
}

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 3; turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 0));
};

afterEach(() => closeAllWebCoreCloudChatThreads());

describe('cloud chats read through the web core (CAN-6092)', () => {
  it("projects the chat's transcript into the shared store under its claim, with its running turn", async () => {
    const connection = fakeConnection();
    const { store, hydrate } = fakeStore();
    expect(
      retainWebCoreCloudChatThread(connection, 1, target, store, false),
    ).not.toBeNull();
    await flush();
    expect(connection.methods).toEqual([
      'core.chat.snapshot.get',
      'core.chat.transcript.page',
      'core.chat.events',
    ]);
    const [chatKey, messages, options] = hydrate.mock.calls.at(-2) ?? [];
    expect(chatKey).toBe('cloud:chat-1');
    expect(messages).toEqual([
      expect.objectContaining({
        messageId: 'm1',
        chatId: 'cloud:chat-1',
        role: 'assistant',
        text: 'From the web core',
      }),
    ]);
    expect(options).toEqual({
      replaceMessages: true,
      transcriptOwner: expect.any(Object),
    });
    // The snapshot's running turn shows, since the claim drops REST turn frames.
    expect(hydrate.mock.calls.at(-1)).toEqual([
      'cloud:chat-1',
      [],
      { status: 'streaming', turnActive: true, error: null },
    ]);
    expect(peekWebCoreCloudChatThread(target, store)).not.toBeNull();
  });

  it('re-reads on a new generation or an evicted transcript, and keeps nothing offline', async () => {
    const connection = fakeConnection();
    const { store, hydrate, reset } = fakeStore();
    const first = retainWebCoreCloudChatThread(
      connection,
      1,
      target,
      store,
      false,
    );
    expect(
      retainWebCoreCloudChatThread(connection, 1, target, store, false),
    ).toBe(first);

    const reread = retainWebCoreCloudChatThread(
      connection,
      1,
      target,
      store,
      true,
    );
    expect(reread).not.toBe(first);

    connection.set({ generation: 2 });
    const next = retainWebCoreCloudChatThread(
      connection,
      2,
      target,
      store,
      false,
    );
    expect(next).not.toBe(reread);
    await flush();
    expect(
      connection.methods.filter((each) => each === 'core.chat.snapshot.get'),
    ).toHaveLength(3);

    hydrate.mockClear();
    connection.set({ state: 'offline' });
    expect(
      retainWebCoreCloudChatThread(connection, 2, target, store, false),
    ).toBeNull();
    // Only the transcript the thread wrote goes; the host's state stays.
    expect(hydrate).toHaveBeenCalledWith('cloud:chat-1', [], {
      replaceMessages: true,
      transcriptOwner: expect.any(Object),
    });
    expect(reset).not.toHaveBeenCalled();
    expect(peekWebCoreCloudChatThread(target, store)).toBeNull();
  });

  it('closes every thread as the connection leaves online, before a pane falls back', () => {
    const connection = fakeConnection();
    const { store, hydrate, release } = fakeStore();
    retainWebCoreCloudChatThread(connection, 1, target, store, false);
    hydrate.mockClear();
    connection.set({ state: 'connecting' });
    // Closed before its first read: it wrote nothing, and hands the chat back.
    expect(hydrate).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledWith('cloud:chat-1', expect.any(Object));
    expect(peekWebCoreCloudChatThread(target, store)).toBeNull();
  });

  it('tells panes when the LRU evicts a thread, so a hidden pane falls back to REST', async () => {
    const connection = fakeConnection();
    const { store, release } = fakeStore();
    const changes = jest.fn();
    const unsubscribe = subscribeWebCoreCloudChatThreads(changes);
    const targets = Array.from(
      { length: WEB_CORE_CLOUD_CHAT_THREAD_LIMIT + 1 },
      (_, index) => ({
        ...target,
        key: `cloud:chat-${index}`,
        chatId: `chat-${index}`,
      }),
    );
    for (const each of targets)
      retainWebCoreCloudChatThread(connection, 1, each, store, false);
    await flush();
    unsubscribe();
    expect(changes).toHaveBeenCalled();
    expect(release).toHaveBeenCalledWith('cloud:chat-0', expect.any(Object));
    expect(peekWebCoreCloudChatThread(targets[0] ?? target, store)).toBeNull();
    expect(
      peekWebCoreCloudChatThread(targets.at(-1) ?? target, store),
    ).not.toBeNull();
  });

  it('keeps a chat shared with this viewer on REST', () => {
    const shell = (sharedFrom: boolean): RemoteControlSessionShellState =>
      ({
        chatSummaries: [
          {
            chatId: 'cloud:chat-1',
            workspaceLocalId: 'cloud:ws:ws-1',
            worktreeLocalId: 'cloud:task:chat-1',
          },
        ],
        workspaces: [
          { localId: 'cloud:ws:ws-1', ...(sharedFrom ? { sharedFrom } : {}) },
        ],
        worktrees: [],
      }) as unknown as RemoteControlSessionShellState;
    expect(webCoreChatScope(shell(false), 'cloud:chat-1')).not.toBeNull();
    expect(webCoreChatScope(shell(true), 'cloud:chat-1')).toBeNull();
  });

  it("never shows a subagent's rows as main-agent replies", () => {
    const projected = projectWebCoreCloudChatMessages({
      chatKey: 'cloud:chat-1',
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          timestamp: 1_000,
          blocks: [{ type: 'text', text: 'Main reply' }],
        },
        {
          id: 'm2',
          role: 'assistant',
          timestamp: 1_001,
          parentToolUseId: 'spawn-1',
          blocks: [{ type: 'text', text: 'Subagent reply' }],
        },
      ],
      tasks: [],
    });
    expect(projected.map((message) => message.messageId)).toEqual(['m1']);
  });

  it("projects a running turn's tool step as one tool card with its result (CAN-6116)", () => {
    // The row the shared thread builds for a live tool step.
    const [step] = projectWebCoreCloudChatMessages({
      chatKey: 'cloud:chat-1',
      messages: [
        {
          id: 'cloud:chat-1:live:turn-1:1',
          role: 'assistant',
          timestamp: 1_000,
          blocks: [
            {
              type: 'tool_use',
              toolUseId: 'call-1',
              toolName: 'Read',
              input: 'a.ts',
            },
            {
              type: 'tool_result',
              toolUseId: 'call-1',
              toolName: 'Read',
              output: 'contents',
              isError: false,
            },
          ],
        },
      ],
      tasks: [],
    });
    expect(step?.text).toBe('');
    expect(step?.parts).toEqual([
      expect.objectContaining({
        kind: 'tool_use',
        data: expect.objectContaining({
          toolUseId: 'call-1',
          toolName: 'Read',
          result: expect.objectContaining({ output: 'contents' }) as unknown,
        }) as unknown,
      }),
    ]);
  });

  it("never evicts a shown pane's thread: the limit counts hidden threads only", () => {
    const connection = fakeConnection();
    const { store } = fakeStore();
    const targets = Array.from(
      { length: WEB_CORE_CLOUD_CHAT_THREAD_LIMIT + 3 },
      (_, index) => ({
        ...target,
        key: `cloud:chat-${index}`,
        chatId: `chat-${index}`,
      }),
    );
    const at = (index: number): typeof target => targets[index] ?? target;
    // Two shown panes, bound first, so they are the oldest.
    const releaseFirst = pinWebCoreCloudChatThread(at(0).key);
    const releaseSecond = pinWebCoreCloudChatThread(at(1).key);
    for (const each of targets)
      retainWebCoreCloudChatThread(connection, 1, each, store, false);
    expect(peekWebCoreCloudChatThread(at(0), store)).not.toBeNull();
    expect(peekWebCoreCloudChatThread(at(1), store)).not.toBeNull();
    // Nine hidden threads: the oldest hidden one goes.
    expect(peekWebCoreCloudChatThread(at(2), store)).toBeNull();
    expect(peekWebCoreCloudChatThread(at(3), store)).not.toBeNull();
    // Hidden again, the first pane's thread is over the limit and goes too.
    releaseFirst();
    expect(peekWebCoreCloudChatThread(at(0), store)).toBeNull();
    releaseSecond();
  });
});

describe("a cloud chat's Stop through its web core thread (CAN-6092)", () => {
  const bound = async (connection: ReturnType<typeof fakeConnection>) => {
    retainWebCoreCloudChatThread(
      connection,
      1,
      target,
      fakeStore().store,
      false,
    );
    await flush();
  };

  it('cancels the turn the web core reports running', async () => {
    const connection = fakeConnection({ activeTurnId: 'turn-1' });
    await bound(connection);
    await expect(stopWebCoreCloudChatThread(target.key)).resolves.toBe(
      'stopped',
    );
    expect(
      connection.calls.filter(
        ({ method }) => method === 'core.chat.turn.cancel',
      ),
    ).toEqual([
      {
        method: 'core.chat.turn.cancel',
        params: { chatId: 'chat-1', turnId: 'turn-1', reason: 'user' },
      },
    ]);
  });

  it('asks to try again when the web core refuses that turn, and fails on anything else', async () => {
    const refused = fakeConnection({
      activeTurnId: 'turn-1',
      cancel: {
        ok: false,
        error: {
          kind: 'failed_precondition',
          message: 'That turn is not running.',
          retry: { kind: 'never' },
        },
      },
    });
    await bound(refused);
    await expect(stopWebCoreCloudChatThread(target.key)).resolves.toBe('stale');
    closeAllWebCoreCloudChatThreads();
    const down = fakeConnection({
      activeTurnId: 'turn-1',
      cancel: {
        ok: false,
        error: {
          kind: 'unavailable',
          message: 'The cloud core is offline.',
          retry: { kind: 'same_request' },
        },
      },
    });
    await bound(down);
    await expect(stopWebCoreCloudChatThread(target.key)).resolves.toBe(
      'failed',
    );
  });

  it('leaves Stop to the binding or REST when the thread knows no running turn, or there is no thread', async () => {
    expect(stopWebCoreCloudChatThread(target.key)).toBeNull();
    const connection = fakeConnection();
    await bound(connection);
    await expect(stopWebCoreCloudChatThread(target.key)).resolves.toBe(
      'fallback',
    );
    expect(connection.methods).not.toContain('core.chat.turn.cancel');
  });
});

describe("a send's Auto pick on its chat's web core thread (CAN-6092)", () => {
  it('reaches the thread of the chat by its external id, and no other', () => {
    const connection = fakeConnection();
    const { store } = fakeStore();
    const thread = retainWebCoreCloudChatThread(
      connection,
      1,
      target,
      store,
      false,
    );
    if (thread === null) throw new Error('no thread');
    const note = jest.spyOn(thread, 'noteAutoRouting');
    const routing = {
      autoRoutedModel: 'model-x',
      autoRoutedModelLabel: 'Model X',
    };
    noteWebCoreCloudChatAutoRouting('chat-1', 'p1', routing);
    noteWebCoreCloudChatAutoRouting('chat-2', 'p2', routing);
    expect(note.mock.calls).toEqual([['p1', routing]]);
  });
});

/** A stream the test feeds and ends. */
function pushStream(): {
  readonly stream: CoreCoworkStream;
  push(value: unknown): void;
  end(): void;
  closed(): boolean;
} {
  const queue: unknown[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  let closed = false;
  return {
    push: (value) => {
      queue.push(value);
      wake?.();
    },
    end: () => {
      ended = true;
      wake?.();
    },
    closed: () => closed,
    stream: {
      next: async () => {
        for (;;) {
          if (queue.length > 0)
            return { done: false as const, value: queue.shift() };
          if (ended || closed) return { done: true as const };
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = null;
        }
      },
      close: () => {
        closed = true;
        wake?.();
        return Promise.resolve();
      },
    },
  };
}

describe("a shared chat's recipient on the web core (CAN-6924)", () => {
  function recording(snapshot?: CanopyCoreRelayLikeReply): ReturnType<
    typeof fakeConnection
  > & {
    readonly events: unknown[];
    /** The `core.chat.events` revision served from now; 6 names a chat. */
    readonly serve: (revision: number) => void;
  } {
    const connection = fakeConnection();
    const events: unknown[] = [];
    const { request, openStream } = connection.invoker;
    let revision = 6;
    return Object.assign(connection, {
      events,
      serve: (next: number) => {
        revision = next;
      },
      schemaRevision: () => revision,
      invoker: {
        ...connection.invoker,
        request: (method: string, params: Record<string, unknown>) =>
          method === 'core.chat.snapshot.get' && snapshot !== undefined
            ? Promise.resolve(snapshot)
            : request(method, params),
        openStream: (method: string, params: Record<string, unknown>) => {
          if (method === 'core.chat.events') events.push(params);
          return openStream(method, params);
        },
      },
    });
  }

  it("follows the task feed narrowed to their chat, and the owner's whole task as before", async () => {
    const recipient = recording();
    retainWebCoreCloudChatThread(
      recipient,
      1,
      { ...target, recipient: true },
      fakeStore().store,
      false,
    );
    await flush();
    expect(recipient.events).toEqual([
      {
        scope: { projectId: 'ws-1', worktreeId: 'chat-1', chatId: 'chat-1' },
        cursor: { daemonEpoch: 'e1', sequence: 3 },
      },
    ]);
    closeAllWebCoreCloudChatThreads();

    const owner = recording();
    retainWebCoreCloudChatThread(owner, 1, target, fakeStore().store, false);
    await flush();
    expect(owner.events).toEqual([
      {
        scope: { projectId: 'ws-1', worktreeId: 'chat-1' },
        cursor: { daemonEpoch: 'e1', sequence: 3 },
      },
    ]);
  });

  it('tells the binding when the web core no longer finds their chat', async () => {
    const connection = recording({
      ok: false,
      error: {
        kind: 'not_found',
        message: 'The chat was not found.',
        retry: { kind: 'never' },
      },
    });
    const notFound = jest.fn();
    const stop = observeWebCoreCloudChatNotFound(target.key, notFound);
    retainWebCoreCloudChatThread(
      connection,
      1,
      { ...target, recipient: true },
      fakeStore().store,
      false,
    );
    await flush();
    expect(notFound).toHaveBeenCalledTimes(1);
    expect(connection.events).toEqual([]);
    stop();
  });

  it('reads again through a fresh thread once a refused one is rebound, as a confirmed share needs', async () => {
    let refused = true;
    const base = recording();
    const { request } = base.invoker;
    const connection = Object.assign(base, {
      invoker: {
        ...base.invoker,
        request: (method: string, params: Record<string, unknown>) =>
          method === 'core.chat.snapshot.get' && refused
            ? Promise.resolve({
                ok: false,
                error: {
                  kind: 'not_found',
                  message: 'The chat was not found.',
                  retry: { kind: 'never' },
                },
              })
            : request(method, params),
      },
    });
    const notFound = jest.fn();
    const stop = observeWebCoreCloudChatNotFound(target.key, notFound);
    const shared = { ...target, recipient: true as const };
    const { store } = fakeStore();
    const first = retainWebCoreCloudChatThread(
      connection,
      1,
      shared,
      store,
      false,
    );
    await flush();
    expect(notFound).toHaveBeenCalledTimes(1);
    expect(connection.events).toEqual([]);
    // The recheck found the chat still shared under the same scope.
    refused = false;
    const rebound = rebindWebCoreCloudChatThread(target.key, first!);
    expect(rebound).not.toBeNull();
    await flush();
    expect(peekWebCoreCloudChatThread(shared, store)).toBe(rebound);
    expect(rebound).not.toBe(first);
    // The fresh thread follows the task feed narrowed to their chat again.
    expect(connection.events).toEqual([
      {
        scope: { projectId: 'ws-1', worktreeId: 'chat-1', chatId: 'chat-1' },
        cursor: { daemonEpoch: 'e1', sequence: 3 },
      },
    ]);
    expect(notFound).toHaveBeenCalledTimes(1);
    stop();
  });

  it('never rebinds through a thread a reconnect already replaced', async () => {
    const connection = recording();
    const shared = { ...target, recipient: true as const };
    const { store } = fakeStore();
    const refused = retainWebCoreCloudChatThread(
      connection,
      1,
      shared,
      store,
      false,
    );
    connection.set({ generation: 2 });
    const replacement = retainWebCoreCloudChatThread(
      connection,
      2,
      shared,
      store,
      false,
    );
    expect(replacement).not.toBe(refused);
    expect(rebindWebCoreCloudChatThread(target.key, refused!)).toBeNull();
    expect(peekWebCoreCloudChatThread(shared, store)).toBe(replacement);
  });

  it("closes a recipient's thread their binding revoked, and opens none for that chat over the connection again, a reconnect included (CAN-6924)", async () => {
    const connection = recording();
    const shared = { ...target, recipient: true as const };
    const { store } = fakeStore();
    retainWebCoreCloudChatThread(connection, 1, shared, store, false);
    await flush();
    expect(connection.events).toHaveLength(1);
    revokeWebCoreCloudChatThread(connection, target.key);
    expect(peekWebCoreCloudChatThread(shared, store)).toBeNull();
    // The listing row still scopes it: the page keeps asking.
    expect(
      retainWebCoreCloudChatThread(connection, 1, shared, store, false),
    ).toBeNull();
    connection.set({ generation: 2 });
    expect(
      retainWebCoreCloudChatThread(connection, 2, shared, store, false),
    ).toBeNull();
    await flush();
    expect(connection.events).toHaveLength(1);
    // A new connection (another account generation) reads it again.
    closeAllWebCoreCloudChatThreads();
    const next = recording();
    expect(
      retainWebCoreCloudChatThread(next, 1, shared, store, false),
    ).not.toBeNull();
    await flush();
    expect(next.events).toHaveLength(1);
  });

  it('hands the transcript back to REST once their scope goes', async () => {
    const store = createChatStore({
      subscribe: (): (() => void) => () => undefined,
      command: () => Promise.resolve({}),
    } as never);
    const shared = { ...target, recipient: true as const };
    retainWebCoreCloudChatThread(recording(), 1, shared, store, false);
    await flush();
    const texts = (): unknown[] =>
      (store.getState().threads[target.key]?.messages ?? []).map(
        (message) => message.text,
      );
    expect(texts()).toEqual(['From the web core']);
    // The share list drops the chat, or a reconnect reached revision 5.
    releaseUnscopedWebCoreCloudChatThreads(() => false);
    store.getState().hydrate(
      target.key,
      [
        {
          messageId: 'rest-1',
          chatId: target.key,
          role: 'assistant',
          text: 'From REST',
          timestamp: 2_000,
        },
      ] as never,
      { replaceMessages: true },
    );
    expect(texts()).toEqual(['From REST']);
    expect(peekWebCoreCloudChatThread(shared, store)).toBeNull();
  });

  it('names their chat to no older server a reconnect reaches', async () => {
    const connection = recording();
    const shared = { ...target, recipient: true as const };
    const { store } = fakeStore();
    retainWebCoreCloudChatThread(connection, 1, shared, store, false);
    await flush();
    expect(connection.events).toHaveLength(1);
    const requestsBefore = connection.calls.length;
    // Reconnected to a server whose task feed takes no chat (revision 5).
    connection.serve(5);
    connection.set({ generation: 2 });
    retainWebCoreCloudChatThread(connection, 2, shared, store, false);
    await flush();
    const scopedToChat = (params: unknown): boolean =>
      typeof params === 'object' &&
      params !== null &&
      'scope' in params &&
      typeof params.scope === 'object' &&
      params.scope !== null &&
      'chatId' in params.scope;
    expect(
      [
        ...connection.calls.slice(requestsBefore).map(({ params }) => params),
        ...connection.events.slice(1),
      ].filter(scopedToChat),
    ).toEqual([]);
  });
});

describe("an open cloud chat's approval requests from the web core (CAN-6509)", () => {
  function withApprovals(
    streams: ReturnType<typeof pushStream>[],
  ): ReturnType<typeof fakeConnection> & { readonly opens: unknown[] } {
    const connection = fakeConnection();
    const opens: unknown[] = [];
    const base = connection.invoker.openStream;
    return Object.assign(connection, {
      opens,
      invoker: {
        ...connection.invoker,
        openStream: (method: string, params: Record<string, unknown>) => {
          if (method !== 'core.approval.request.events')
            return base(method, params);
          opens.push(params);
          const next = streams.shift();
          return next === undefined
            ? new Promise<never>(() => undefined)
            : Promise.resolve(next.stream);
        },
      },
    });
  }

  const request = (sequence: number): Record<string, unknown> => ({
    kind: 'item',
    cursor: { daemonEpoch: 'web-core', sequence },
    item: { kind: 'resolved', requestId: 'chat-1/approval-1' },
  });

  afterEach(() => jest.useRealTimers());

  it('re-reads on open and on each request or settlement, and resumes from its cursor after the stream ends', async () => {
    jest.useFakeTimers();
    const first = pushStream();
    const second = pushStream();
    const connection = withApprovals([first, second]);
    const { store } = fakeStore();
    const changes = jest.fn();
    const stop = observeWebCoreCloudChatApprovals(target.key, changes);
    // Nothing is followed while no thread is bound, as with the flag off.
    await jest.advanceTimersByTimeAsync(10);
    expect(connection.opens).toEqual([]);

    retainWebCoreCloudChatThread(connection, 1, target, store, false);
    await jest.advanceTimersByTimeAsync(10);
    expect(connection.opens).toEqual([
      { scope: { chatId: 'chat-1' }, cursor: null },
    ]);
    // What came before the open.
    expect(changes).toHaveBeenCalledTimes(1);
    first.push(request(7));
    await jest.advanceTimersByTimeAsync(10);
    expect(changes).toHaveBeenCalledTimes(2);

    first.end();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(connection.opens).toEqual([
      { scope: { chatId: 'chat-1' }, cursor: null },
      {
        scope: { chatId: 'chat-1' },
        cursor: { daemonEpoch: 'web-core', sequence: 7 },
      },
    ]);
    // What went by while it was down.
    expect(changes).toHaveBeenCalledTimes(3);

    stop();
    expect(second.closed()).toBe(true);
  });

  it('reopens without its cursor once the web core says the cursor is stale', async () => {
    jest.useFakeTimers();
    const first = pushStream();
    const second = pushStream();
    const connection = withApprovals([first, second]);
    const { store } = fakeStore();
    const changes = jest.fn();
    const stop = observeWebCoreCloudChatApprovals(target.key, changes);
    retainWebCoreCloudChatThread(connection, 1, target, store, false);
    await jest.advanceTimersByTimeAsync(10);
    first.push(request(7));
    // Core's cursor reset: re-list and follow from now.
    first.push({
      kind: 'end',
      cursor: null,
      outcome: 'error',
      error: {
        kind: 'failed_precondition',
        message: 'Recovery required.',
        retry: {
          kind: 'after_refresh',
          resource: 'core.approval.request.list',
        },
      },
    });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(connection.opens).toEqual([
      { scope: { chatId: 'chat-1' }, cursor: null },
      { scope: { chatId: 'chat-1' }, cursor: null },
    ]);
    expect(changes).toHaveBeenCalledTimes(3);
    stop();
  });

  it('stops on a refusal, and when the thread closes', async () => {
    jest.useFakeTimers();
    const refused = pushStream();
    const connection = withApprovals([refused]);
    const { store } = fakeStore();
    const changes = jest.fn();
    const stop = observeWebCoreCloudChatApprovals(target.key, changes);
    retainWebCoreCloudChatThread(connection, 1, target, store, false);
    await jest.advanceTimersByTimeAsync(10);
    refused.push({
      kind: 'end',
      cursor: null,
      outcome: 'error',
      error: { kind: 'capability_unavailable', message: 'Off.' },
    });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(connection.opens).toHaveLength(1);

    const open = pushStream();
    const again = withApprovals([open]);
    closeAllWebCoreCloudChatThreads();
    retainWebCoreCloudChatThread(again, 2, target, store, false);
    await jest.advanceTimersByTimeAsync(10);
    expect(again.opens).toHaveLength(1);
    closeAllWebCoreCloudChatThreads();
    await jest.advanceTimersByTimeAsync(10);
    expect(open.closed()).toBe(true);
    stop();
  });
});

describe("an open cloud chat's runtime and questions from its web core thread (CAN-6509)", () => {
  /** A connection whose chat events stream the test feeds. */
  function withEvents(
    events: ReturnType<typeof pushStream>,
    activeTurnId?: string,
  ): ReturnType<typeof fakeConnection> {
    const connection = fakeConnection(
      activeTurnId === undefined ? {} : { activeTurnId },
    );
    const base = connection.invoker.openStream;
    return Object.assign(connection, {
      invoker: {
        ...connection.invoker,
        openStream: (method: string, params: Record<string, unknown>) =>
          method === 'core.chat.events'
            ? Promise.resolve(events.stream)
            : base(method, params),
      },
    });
  }
  const batch = (
    revision: number,
    change: Record<string, unknown>,
  ): Record<string, unknown> => ({
    kind: 'item',
    cursor: { daemonEpoch: 'e1', sequence: revision },
    item: {
      schemaVersion: 1,
      eventId: `ev-${revision}`,
      occurredAt: '2026-11-12T21:00:00.000Z',
      projectId: 'ws-1',
      worktreeId: 'chat-1',
      baseRevision: revision - 1,
      revision,
      changes: [change],
    },
  });

  it('reports whether its turn runs, now and as it changes, and not running once no thread holds it', async () => {
    const events = pushStream();
    const { store } = fakeStore();
    const running: boolean[] = [];
    const stop = observeWebCoreCloudChatRunning(target.key, (each) =>
      running.push(each),
    );
    // Nothing while no thread is bound, as with the flag off.
    await flush();
    expect(running).toEqual([]);

    retainWebCoreCloudChatThread(
      withEvents(events, 'turn-1'),
      1,
      target,
      store,
      false,
    );
    await flush();
    expect(running).toEqual([true]);
    events.push(
      batch(4, {
        type: 'runtime.patched',
        chatId: 'chat-1',
        runtime: { status: 'idle', queuedMessageIds: [] },
      }),
    );
    await flush();
    expect(running).toEqual([true, false]);

    retainWebCoreCloudChatThread(
      withEvents(pushStream(), 'turn-2'),
      2,
      target,
      store,
      false,
    );
    await flush();
    closeAllWebCoreCloudChatThreads();
    await flush();
    expect(running).toEqual([true, false, true, false]);
    stop();
  });

  it('reports each change to its unanswered questions, never on attach', async () => {
    const events = pushStream();
    const { store } = fakeStore();
    const changes = jest.fn();
    const stop = observeWebCoreCloudChatQuestions(target.key, changes);
    retainWebCoreCloudChatThread(withEvents(events), 1, target, store, false);
    await flush();
    expect(changes).not.toHaveBeenCalled();
    events.push(
      batch(4, {
        type: 'pending_question.upserted',
        question: {
          requestId: 'question-1',
          chatId: 'chat-1',
          questions: [{ question: 'Ship it?', options: [] }],
        },
      }),
    );
    await flush();
    expect(changes).toHaveBeenCalledTimes(1);
    events.push(
      batch(5, {
        type: 'pending_question.removed',
        requestId: 'question-1',
        chatId: 'chat-1',
      }),
    );
    await flush();
    expect(changes).toHaveBeenCalledTimes(2);
    stop();
    events.push(
      batch(6, {
        type: 'pending_question.upserted',
        question: { requestId: 'question-2', chatId: 'chat-1', questions: [] },
      }),
    );
    await flush();
    expect(changes).toHaveBeenCalledTimes(2);
  });

  // The binding re-reads its snapshot for these, against what it shows:
  // every revision 5 batch carries the chat's agent tasks and work (CAN-6746).
  describe('agent tasks and agent work (CAN-6746)', () => {
    const parked = {
      reason: 'wake_limit',
      since: '2026-11-18T12:00:00.000Z',
    };
    const row = {
      taskId: 'task-1',
      stateVersion: '1',
      kind: 'background_shell',
      harness: 'CLAUDE_CODE',
      status: 'running',
      stopReason: null,
      native: {},
      parentTaskId: null,
      spawnTurnId: null,
      spawnToolCallId: null,
      title: null,
      description: null,
      prompt: null,
      subagentType: null,
      thinkingEffort: null,
      costUsd: null,
      summary: null,
      outputTail: null,
      model: null,
      usage: null,
      error: null,
      createdAtMs: null,
      startedAtMs: null,
      updatedAtMs: null,
      completedAtMs: null,
      approvalPending: false,
      background: true,
    };
    const items = (
      revision: number,
      changes: Record<string, unknown>[],
    ): Record<string, unknown> => ({
      ...batch(revision, {}),
      item: { ...(batch(revision, {}).item as object), changes },
    });
    const core = (
      tasks: readonly unknown[],
      wakeParked: unknown,
      backgroundWork: unknown = null,
    ): Record<string, unknown>[] => [
      { type: 'agent_tasks.replaced', chatId: 'chat-1', tasks },
      {
        type: 'agent_work.changed',
        chatId: 'chat-1',
        wakeParked,
        backgroundWork,
      },
    ];
    const reply = (id: string): Record<string, unknown> => ({
      type: 'message.upserted',
      chatId: 'chat-1',
      message: { id, role: 'assistant', timestamp: 1, blocks: [] },
    });
    function observed(): {
      readonly events: ReturnType<typeof pushStream>;
      readonly reads: jest.Mock;
      readonly stop: () => void;
    } {
      const events = pushStream();
      const { store } = fakeStore();
      const reads = jest.fn();
      const stop = observeWebCoreCloudChatAgentTasks(target.key, reads);
      // A web core that serves agent_work.changed (events revision 5).
      const connection = Object.assign(withEvents(events), {
        schemaRevision: () => 5,
      });
      retainWebCoreCloudChatThread(connection, 1, target, store, false);
      return { events, reads, stop };
    }

    // The host compares it with what it shows, and with a read still out
    // that may answer from before it: the batch never decides that.
    it("hands the host each batch's agent work, even one it shows, once per batch", async () => {
      const { events, reads, stop } = observed();
      await flush();
      for (let revision = 4; revision < 7; revision += 1)
        events.push(
          items(revision, [reply(`m${revision}`), ...core([], null)]),
        );
      events.push(items(7, [reply('m7')]));
      await flush();
      expect(reads.mock.calls).toEqual([
        // Its snapshot read asks for agent work to be read again.
        [],
        [{ wakeParked: null, backgroundWork: null }],
        [{ wakeParked: null, backgroundWork: null }],
        [{ wakeParked: null, backgroundWork: null }],
      ]);
      stop();
    });

    it('asks for a whole read, once, for a batch that changes both its agent tasks and its agent work', async () => {
      const { events, reads, stop } = observed();
      await flush();
      events.push(items(4, core([], null)));
      await flush();
      reads.mockClear();
      events.push(items(5, core([row], parked)));
      await flush();
      expect(reads.mock.calls).toEqual([[]]);
      stop();
    });
  });
});

describe("an open cloud chat's Core session from its web core thread (CAN-6509)", () => {
  it('reports the session, runtime and running turn the thread read, and null once no thread holds it', async () => {
    const connection = fakeConnection({ activeTurnId: 'turn-1' });
    const request = connection.invoker.request;
    const named = Object.assign(connection, {
      invoker: {
        ...connection.invoker,
        request: async (method: string, params: Record<string, unknown>) => {
          const reply = await request(method, params);
          return method === 'core.chat.snapshot.get' && reply.ok
            ? ok({
                ...(typeof reply.value === 'object' && reply.value !== null
                  ? reply.value
                  : {}),
                sessionId: 'session-1',
              })
            : reply;
        },
      },
    });
    const { store } = fakeStore();
    const sessions: unknown[] = [];
    const stop = observeWebCoreCloudChatSession(target.key, (session) =>
      sessions.push(session),
    );
    // Nothing while no thread is bound, as with the flag off.
    await flush();
    expect(sessions).toEqual([]);
    retainWebCoreCloudChatThread(named, 1, target, store, false);
    await flush();
    expect(sessions).toEqual([
      {
        sessionId: 'session-1',
        runtimeStatus: 'streaming',
        activeTurnId: 'turn-1',
      },
    ]);
    closeAllWebCoreCloudChatThreads();
    await flush();
    expect(sessions).toEqual([
      {
        sessionId: 'session-1',
        runtimeStatus: 'streaming',
        activeTurnId: 'turn-1',
      },
      null,
    ]);
    stop();
  });

  it('reports a first read that names no session', async () => {
    const { store } = fakeStore();
    const sessions: unknown[] = [];
    const stop = observeWebCoreCloudChatSession(target.key, (session) =>
      sessions.push(session),
    );
    retainWebCoreCloudChatThread(fakeConnection(), 1, target, store, false);
    await flush();
    expect(sessions).toEqual([null]);
    stop();
  });

  it('keeps the thread of a chat bound with no pane past the limit, and it names the session (CAN-7248)', async () => {
    const plain = fakeConnection();
    const request = plain.invoker.request;
    const connection = Object.assign(plain, {
      invoker: {
        ...plain.invoker,
        request: async (method: string, params: Record<string, unknown>) => {
          const reply = await request(method, params);
          return method === 'core.chat.snapshot.get' && reply.ok
            ? ok({ ...Object(reply.value), sessionId: 'session-1' })
            : reply;
        },
      },
    });
    const { store } = fakeStore();
    const sessions: (string | null)[] = [];
    const stop = observeWebCoreCloudChatSession(target.key, (session) =>
      sessions.push(session?.sessionId ?? null),
    );
    const release = keepWebCoreCloudChatThread(target.key);
    retainWebCoreCloudChatThread(connection, 1, target, store, false);
    for (let index = 0; index <= WEB_CORE_CLOUD_CHAT_THREAD_LIMIT; index += 1)
      retainWebCoreCloudChatThread(
        connection,
        1,
        { ...target, key: `cloud:other-${index}`, chatId: `other-${index}` },
        store,
        false,
      );
    await flush();
    // Its binding adopts the session the thread names, with no REST stream.
    expect(peekWebCoreCloudChatThread(target, store)).not.toBeNull();
    expect(sessions).toEqual(['session-1']);
    // Released (the binding went), it is the oldest hidden thread: evicted.
    release();
    expect(peekWebCoreCloudChatThread(target, store)).toBeNull();
    stop();
  });
});
