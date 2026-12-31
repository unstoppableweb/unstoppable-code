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
  CONVERSATION_NOT_LOADED,
  createConversationV2Store,
  type ConversationQueueRoute,
} from '@/lib/cloud-client/session-v2/store';
import {
  CONVERSATION_OFFLINE,
  CONVERSATION_TOO_LARGE,
  createConversationHostBindingResource,
  type WebCoreBindingConversation,
  type WebCoreBindingSession,
} from '@/lib/cloud-client/session-v2/host-binding';
import { conversationHistoryNotice } from '@/components/chat/conversation-history-notice';
import {
  CONVERSATION_DELIVERY_UNSAVED,
  holdsConversationBinding,
} from '@/lib/cloud-client/session-v2/send-failure-notices';
import { parseConversationSnapshot } from '@/lib/cloud/conversation-v2-wire';
import {
  ConversationTransportError,
  type ConversationBinding,
} from '@/lib/cloud-client/transport/conversation-v2-transport-contract';

const ACCOUNT = 'account-1';
const GENERATION = 'generation-1';
const CHAT = 'chat-1';
const SESSION = 'session-1';
const TOO_LARGE = Symbol('too large');
const UNTYPED = Symbol('untyped');
type Pages = Record<string, unknown>;

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1) await sleep(0);
};
async function until(done: () => boolean): Promise<void> {
  for (let tries = 0; !done(); tries += 1) {
    if (tries > 500) throw new Error('Timed out waiting');
    await sleep(10);
  }
}
function deferred<T>() {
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
const message = (id: string, seq: number, more: object = {}) => ({
  id,
  seq,
  role: 'ASSISTANT',
  content: [{ type: 'text', text: id }],
  clientRequestId: `request-${id}`,
  createdAt: '2026-11-14T10:00:00.000Z',
  updatedAt: '2026-11-14T10:00:00.000Z',
  turnId: null,
  ...more,
});
const turn = (n: number, more: object = {}) => ({
  turnId: `turn-${n}`,
  queueOrder: String(n),
  clientRequestId: `request-turn-${n}`,
  userMessageId: `row-${2 * n - 1}`,
  inferenceRunId: `run-${n}`,
  assistantMessageId: `row-${2 * n}`,
  status: 'COMPLETED',
  ...more,
});
const row = (seq: number) =>
  message(`row-${seq}`, seq, {
    role: seq % 2 === 1 ? 'USER' : 'ASSISTANT',
    turnId: `turn-${Math.ceil(seq / 2)}`,
  });
const snapshot = (
  stateVersion: string,
  messages: readonly object[],
  turns: readonly object[] = [],
  historyCursor: string | null = null,
) => ({
  protocolVersion: 2,
  sessionId: SESSION,
  stateVersion,
  sessionStatus: 'OPEN',
  messages,
  turns,
  pendingTurnCount: 0,
  hasMoreHistory: historyCursor !== null,
  historyCursor,
  eventAfter: '0',
  streamResume: 'resume-1',
});
const older = (
  messages: ReadonlyArray<{ readonly seq: number }>,
  turns: readonly object[] = [],
  historyCursor: string | null = null,
) => ({
  '@type': 'agent_conversation_history_page',
  protocolVersion: 2,
  sessionId: SESSION,
  snapshotStateVersion: '9',
  messageWatermark: String(messages[0]?.seq),
  eventAfter: '0',
  messages,
  turns,
  hasMoreHistory: historyCursor !== null,
  historyCursor,
});
const cached = (
  messages: readonly object[],
  turns: readonly object[] = [],
): ConversationV2CacheRecord => ({
  accountKey: ACCOUNT,
  authGeneration: GENERATION,
  chatId: CHAT,
  state: reduceConversationV2(initialConversationV2State(binding), {
    type: 'snapshot.install',
    binding,
    snapshot: parseConversationSnapshot(snapshot('3', messages, turns)),
  }),
  draftText: '',
  updatedAtMs: 1,
});
const cacheOf = (
  over: Partial<ConversationV2Persistence> = {},
): ConversationV2Persistence => ({
  get: async () => null,
  put: async (record) => record,
  activateAccountGeneration: async () => undefined,
  uncached: () => false,
  revokeAccount: async () => undefined,
  close: () => undefined,
  ...over,
});
const NO_SENDS: ConversationQueueRoute = {
  send: () => new Promise(() => undefined),
  command: () => Promise.reject(new Error('No command here')),
  editHold: () => Promise.reject(new Error('No hold here')),
  releaseHold: () => Promise.resolve(),
};
const storeWith = (
  readSnapshot: () => Promise<unknown>,
  persistence = cacheOf(),
  queueRoute = NO_SENDS,
) =>
  createConversationV2Store({
    binding,
    readSnapshot: async (bound) => ({
      binding: bound,
      value: parseConversationSnapshot(await readSnapshot()),
    }),
    readOlder: () => Promise.reject(new Error('No older page here')),
    queueRoute,
    persistence,
    accountKey: ACCOUNT,
    authGeneration: GENERATION,
    webCore: { session: { runtimeStatus: 'RUNNING', activeTurnId: 'turn-1' } },
  });

it.each(['a finished turn', 'any change'])(
  'reads a chat without waiting for its cache, prefers the network, and reads again after %s',
  async (change) => {
    const cache = deferred<ConversationV2CacheRecord | null>();
    let reads = 0;
    const store = storeWith(
      async () => snapshot(String(4 + (reads += 1)), [message('network', 2)]),
      cacheOf({ get: () => cache.promise }),
    );
    const started = store.start();
    await flush();
    expect(reads).toBe(1);
    if (change === 'any change') store.readWebCoreChange();
    else
      store.observeWebCoreSession({
        runtimeStatus: 'OPEN',
        activeTurnId: null,
      });
    cache.resolve(cached([message('cached', 1)]));
    await started;
    const state = store.getSnapshot();
    expect(state).toMatchObject({ status: 'ready', stateVersion: '5' });
    expect(state.messages.map((each) => each.id)).toContain('network');
    await until(() => store.getSnapshot().stateVersion === '6');
    store.dispose();
  },
);

interface Opening {
  readonly thread?: {
    readonly latest?: WebCoreBindingConversation;
    readonly reread?: WebCoreBindingConversation;
  };
  readonly pages?: Pages;
  readonly record?: ConversationV2CacheRecord;
  readonly cache?: ConversationV2Persistence;
  readonly rotated?: boolean;
  readonly named?: boolean;
  readonly listed?: { sessionId: string; protocolVersion: 1 | 2 } | null;
}
function opening({
  thread = {},
  pages = { '': snapshot('5', [message('network', 2)]) },
  record,
  cache,
  rotated = false,
  listed = { sessionId: SESSION, protocolVersion: 2 },
}: Opening = {}) {
  const calls: string[] = [];
  const activation = deferred<Error | null>();
  let activated = !rotated;
  let holds = 0;
  let name = (_session: WebCoreBindingSession): void => undefined;
  const resource = createConversationHostBindingResource({
    identity: {
      accountKey: ACCOUNT,
      authGeneration: GENERATION,
      localChatId: `cloud:${CHAT}`,
      externalChatId: CHAT,
      workspaceLocalId: 'cloud:ws:ws-1',
      worktreeLocalId: `cloud:task:${CHAT}`,
    },
    persistence:
      cache ??
      cacheOf({
        get: async () =>
          activated ? (record ?? null) : CONVERSATION_V2_PERSISTENCE_REVOKED,
        put: async (written) => {
          if (written.draftText) calls.push(`write ${written.draftText}`);
          return activated ? written : CONVERSATION_V2_PERSISTENCE_REVOKED;
        },
        activateAccountGeneration: async () => {
          const error = await activation.promise;
          if (error) throw error;
          activated = true;
          calls.push('activated');
        },
      }),
    legacyAdapter: ({ identity, binding: bound }) => {
      const adapter: jest.Mock = jest.fn(() => ({
        protocolVersion: 1,
        start: async () => undefined,
        getSnapshot: () => ({
          ...emptyView,
          hostStatus: 'ready',
          binding: {
            ...identity,
            coreSessionId: bound.sessionId,
            protocolVersion: 1,
            bindingGeneration: bound.bindingGeneration,
          },
        }),
        subscribe: () => () => undefined,
        setDraft: () => undefined,
        getDraft: () => '',
        quarantinedForHandover: () => [],
        revokeAccount: async () => undefined,
        dispose: () => undefined,
      }));
      return adapter();
    },
    queueRoute: {
      ...NO_SENDS,
      send: () => {
        calls.push('send');
        return new Promise(() => undefined);
      },
    },
    listedSession: () => listed ?? undefined,
    webCoreSession: {
      observe: (listener) => {
        name = listener;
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
        latest: () => thread.latest ?? null,
        reread: async () => thread.reread ?? null,
        page: (cursor = '') => {
          const page = pages[cursor];
          if (page === UNTYPED) throw new TypeError('raw invoker failure');
          calls.push(`page ${cursor}`);
          if (page === TOO_LARGE) return Promise.resolve({ tooLarge: true });
          return Promise.resolve(page === undefined ? null : { page });
        },
      },
    },
  });
  const emptyView = resource.getSnapshot();
  const transcript = () => JSON.stringify(resource.getSnapshot().transcript);
  const chat = {
    resource,
    calls,
    holds: () => holds,
    view: () => resource.getSnapshot(),
    transcript,
    name: (sessionId: string) =>
      name({ sessionId, runtimeStatus: 'idle', activeTurnId: null }),
    open: () => resource.open().catch((error: unknown) => error),
    activate: async (error: Error | null = null): Promise<void> => {
      activation.resolve(error);
      await flush();
    },
    loadOlder: async (times = 1): Promise<void> => {
      for (let page = 0; page < times; page += 1) {
        await resource.loadOlder();
        await flush();
      }
    },
    readAgain: async (): Promise<void> => {
      resource.readWebCoreSnapshot?.();
      await flush();
    },
    expectRows: (...ids: string[]): void => {
      const shown = transcript();
      const at = ids.map((id) => shown.indexOf(`"id":"${id}",`));
      expect([ids, at]).toEqual([
        ids,
        at.filter((index) => index >= 0).sort((a, b) => a - b),
      ]);
      for (const id of ids)
        expect(shown.split(`"id":"${id}",`)).toHaveLength(2);
    },
  };
  return chat;
}
const opened = async (options?: Opening) => {
  const chat = opening(options);
  if (options?.named) chat.name(SESSION);
  await chat.activate();
  await chat.open();
  await flush();
  return chat;
};
const threadAt = (stateVersion: string, sessionId = SESSION) => ({
  sessionId,
  value: {
    ...snapshot(stateVersion, [message('from-thread', 3)]),
    sessionId,
  },
});

describe('opening a chat', () => {
  it.each<[string, Opening]>([
    ['a page', {}],
    ['the thread', { thread: { latest: threadAt('7') } }],
    ['the cache', { record: cached([message('cached', 1)]) }],
  ])(
    'shows nothing from %s until the account is confirmed, and never once it is refused',
    async (_source, options) => {
      const refusals: Array<[Error, string]> = [
        [new ConversationV2GenerationRevokedError(), 'revoked'],
        [new Error('Unable to open the conversation cache'), 'error'],
      ];
      for (const [refusal, hostStatus] of refusals) {
        const chat = opening(options);
        const open = chat.open();
        await flush();
        const nothing = { stateVersion: null, transcript: [] };
        expect(chat.view()).toMatchObject(nothing);
        await chat.activate(refusal);
        expect(await open).toBe(hostStatus === 'error' ? refusal : undefined);
        expect(chat.view()).toMatchObject({ ...nothing, hostStatus });
        chat.resource.dispose();
      }
    },
  );

  it('reads during the account switch, keeps what was typed, and saves it once the switch is done', async () => {
    const chat = opening({ rotated: true });
    const open = chat.open();
    await flush();
    expect(chat.calls).toEqual(['page ']);
    chat.resource.setDraft('typed early');
    await sleep(300);
    expect(chat.view().draft).toBe('typed early');
    await chat.activate();
    await open;
    await until(() => chat.calls.length === 3);
    expect(chat.calls).toEqual(['page ', 'activated', 'write typed early']);
    expect(chat.view()).toMatchObject({
      hostStatus: 'ready',
      stateVersion: '5',
    });
    chat.resource.dispose();
  });

  it('works without a cache that never opens, but keeps a message it cannot save instead of sending it', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    const stalled = { open: () => ({}) } as unknown as IDBFactory;
    const cache = createSharedConversationV2Persistence(() =>
      createConversationV2Persistence({ indexedDB: stalled }),
    ).lease();
    cache.acquire();
    const chat = await opened({ cache });
    expect(chat.view()).toMatchObject({
      hostStatus: 'ready',
      stateVersion: '5',
    });
    const id = chat.resource.send({ content: 'Hello' });
    const entry = () => chat.view().localDeliveries[0];
    const failed = () => entry()?.status === 'failed';
    await until(failed);
    expect(entry()).toMatchObject({
      input: { content: 'Hello' },
      lastErrorCode: CONVERSATION_DELIVERY_UNSAVED,
    });
    expect(holdsConversationBinding(entry())).toBe(true);
    chat.resource.retry(id);
    expect(failed()).toBe(false);
    await until(failed);
    expect(chat.calls).not.toContain('send');
    chat.resource.cancelDelivery(id);
    expect(entry()).toBeUndefined();
    chat.resource.dispose();
  }, 10_000);

  const other = threadAt('7', 'session-other');
  const error = (text: string, retryable = true) => ({
    stateVersion: null,
    snapshotError: { message: text, retryable },
  });
  it.each<[string, Opening, object]>([
    [
      "the thread's last read",
      { thread: { latest: threadAt('7') } },
      { stateVersion: '7' },
    ],
    [
      'a new read through the thread',
      { thread: { reread: threadAt('8') } },
      { stateVersion: '8' },
    ],
    [
      "its own page when the thread holds another session's",
      { thread: { latest: other, reread: other } },
      { stateVersion: '5' },
    ],
    [
      'an offline notice when nothing answers',
      { pages: {} },
      error(CONVERSATION_OFFLINE),
    ],
    [
      'a plain error when the read breaks',
      { pages: { '': UNTYPED } },
      error(CONVERSATION_NOT_LOADED),
    ],
    [
      'a too-large notice for a message over the limit',
      { pages: { '': TOO_LARGE } },
      error(CONVERSATION_TOO_LARGE, false),
    ],
  ])('shows %s', async (_what, options, shown) => {
    const chat = await opened(options);
    expect(chat.view()).toMatchObject(shown);
    expect(chat.holds()).toBe(1);
    chat.resource.dispose();
    expect(chat.holds()).toBe(0);
  });

  it('follows the session the thread names, from none or from an earlier one the list named', async () => {
    for (const listed of [
      null,
      { sessionId: 'session-before', protocolVersion: 2 as const },
    ]) {
      const chat = await opened({ listed });
      if (listed === null) {
        expect(chat.view().hostStatus).toBe('discovering');
        expect(chat.calls).not.toContain('page ');
      }
      chat.name(SESSION);
      await flush();
      expect(chat.view()).toMatchObject({
        hostStatus: 'ready',
        stateVersion: '5',
        binding: { coreSessionId: SESSION },
      });
      chat.resource.dispose();
    }
  });

  it('opens a chat of the first protocol version as that version', async () => {
    const chat = await opened({
      listed: { sessionId: 'session-v1', protocolVersion: 1 },
    });
    expect(chat.view().binding).toMatchObject({
      coreSessionId: 'session-v1',
      protocolVersion: 1,
    });
    chat.resource.dispose();
  });
});

describe('Load older', () => {
  const capped: Pages = {
    '': snapshot('9', [row(4)], [turn(2)], 'older-1'),
    'older-1': older([row(3)], [turn(2)], 'older-2'),
    'older-2': older([row(1), row(2)], [turn(1)]),
  };
  const every = ['row-1', 'row-2', 'row-3', 'row-4'];
  const whole = snapshot('9', [1, 2, 3, 4].map(row), [turn(1), turn(2)]);
  const openPrompt: Pages = {
    '': {
      ...snapshot(
        '9',
        [
          message('queued', 2, { role: 'USER', turnId: 'turn-queued' }),
          message('done-5', 5),
        ],
        [
          turn(1, {
            turnId: 'turn-queued',
            userMessageId: 'queued',
            inferenceRunId: null,
            assistantMessageId: null,
            status: 'QUEUED',
          }),
        ],
        'older-1',
      ),
      pendingTurnCount: 1,
    },
    'older-1': older([message('done-1', 1), message('done-4', 4)]),
  };

  it('says when an older page fails, and Try again brings that page in', async () => {
    const pages: Pages = {
      '': snapshot('9', [message('newest', 4)], [], 'older-1'),
    };
    const chat = await opened({ pages });
    const notice = () => {
      const { snapshotError, olderPageError } = chat.view();
      return conversationHistoryNotice({
        loadError: snapshotError?.message,
        olderError: olderPageError,
        authoritative: undefined,
      });
    };
    await chat.loadOlder();
    expect(chat.view().snapshotError).toBeNull();
    chat.expectRows('newest');
    expect(notice()).toEqual({ message: CONVERSATION_OFFLINE, retry: 'older' });
    pages['older-1'] = UNTYPED;
    await chat.loadOlder();
    expect(chat.view().olderPageError?.message).toBe(CONVERSATION_NOT_LOADED);
    expect(notice()).toEqual({ message: null, retry: 'older' });
    pages['older-1'] = older([message('oldest', 1)]);
    await chat.loadOlder();
    chat.expectRows('oldest', 'newest');
    expect(notice()).toBeNull();
    expect(
      conversationHistoryNotice({
        loadError: CONVERSATION_TOO_LARGE,
        olderError: { message: CONVERSATION_OFFLINE, retryable: true },
        authoritative: undefined,
      }),
    ).toEqual({ message: CONVERSATION_TOO_LARGE, retry: null });
    chat.resource.dispose();
  });

  const plain = (seq: number) => message(`plain-${seq}`, seq);
  it.each<[string, Opening, number, string[]]>([
    [
      'missing between the cache and a short page',
      {
        record: cached([1, 2, 3, 4].map(plain)),
        pages: {
          '': snapshot('9', [plain(7), plain(8)], [], 'older-1'),
          'older-1': older([plain(5), plain(6)], [], 'older-2'),
          'older-2': older([plain(3), plain(4)], [], 'older-3'),
          'older-3': older([plain(1), plain(2)]),
        },
      },
      3,
      [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => `plain-${seq}`),
    ],
    [
      'when a page splits a prompt from its cached reply',
      {
        record: cached([1, 2, 3, 4].map(row), [turn(1), turn(2)]),
        pages: capped,
      },
      2,
      every,
    ],
    [
      'on both sides of a prompt still waiting',
      { pages: openPrompt },
      1,
      ['done-1', 'done-4', 'done-5'],
    ],
  ])('brings back every row once %s', async (_when, options, times, rows) => {
    const chat = await opened(options);
    await chat.loadOlder(times);
    chat.expectRows(...rows);
    chat.resource.dispose();
  });

  it.each<[string, Pages[], number, string[]]>([
    [
      'after it loaded around a prompt still waiting',
      [openPrompt, openPrompt],
      1,
      ['done-1', 'done-4', 'done-5'],
    ],
    [
      'after shorter pages that do not join the cached rows',
      [{ '': whole }, capped, capped],
      2,
      every,
    ],
  ])(
    'still reaches every row when the chat reopens from its cache %s',
    async (_when, visits, times, rows) => {
      const shared = createSharedConversationV2Persistence(() =>
        createConversationV2Persistence({ indexedDB: undefined }),
      );
      shared.lease().acquire();
      for (const [index, pages] of visits.entries()) {
        const cache = shared.lease();
        cache.acquire();
        const chat = await opened({ cache, pages });
        const last = index === visits.length - 1;
        if (last || pages === openPrompt) await chat.loadOlder(times);
        if (last) chat.expectRows(...rows);
        chat.resource.dispose();
        await flush();
      }
    },
  );

  const PRIOR = { turnId: 'turn-prior', historySegment: -1 };
  const priorTurn = turn(1, {
    ...PRIOR,
    userMessageId: 'prior-prompt',
    assistantMessageId: 'prior-reply',
  });
  const priorWindow = (more: object = {}, cursor: string | null = null) =>
    snapshot(
      '9',
      [message('prior-reply', 2, { ...PRIOR, ...more }), message('current', 1)],
      [priorTurn],
      cursor,
    );

  it("keeps an earlier session's restored prompt when the same page is read again", async () => {
    const chat = await opened({
      named: true,
      pages: {
        '': priorWindow({}, 'prior'),
        prior: older(
          [message('prior-prompt', 1, { ...PRIOR, role: 'USER' })],
          [priorTurn],
        ),
      },
    });
    await chat.loadOlder();
    await chat.readAgain();
    expect(chat.calls.filter((call) => call === 'page ')).toHaveLength(2);
    chat.expectRows('prior-prompt', 'prior-reply', 'current');
    chat.resource.dispose();
  });

  it('keeps every row when a second read reaches further back', async () => {
    const pages = { ...capped };
    const chat = await opened({ named: true, pages });
    pages[''] = {
      ...whole,
      messages: [
        message('prior', 1, { historySegment: -1 }),
        ...whole.messages,
      ],
    };
    await chat.readAgain();
    chat.expectRows('prior', ...every);
    await chat.loadOlder();
    chat.expectRows('prior', ...every);
    chat.resource.dispose();
  });

  it("clears an earlier session's tools notice once a second read has the tools", async () => {
    const pages: Pages = {
      '': priorWindow({ historyToolActivityIncomplete: true }),
    };
    const chat = await opened({ named: true, pages });
    expect(chat.transcript()).toContain('history-tools-unavailable');
    pages[''] = priorWindow();
    await chat.readAgain();
    expect(chat.transcript()).not.toContain('history-tools-unavailable');
    chat.expectRows('prior-reply', 'current');
    chat.resource.dispose();
  });
});

describe('the chat cache every open chat shares', () => {
  const setup = () => {
    const calls: string[] = [];
    let revoked = false;
    let failing = false;
    const page = createSharedConversationV2Persistence(() => {
      calls.push('open');
      return cacheOf({
        get: async () => (revoked ? CONVERSATION_V2_PERSISTENCE_REVOKED : null),
        activateAccountGeneration: async (account, generation) => {
          calls.push(`${account}/${generation}`);
          if (failing) throw new Error('The cache could not be opened');
        },
        close: () => void calls.push('close'),
      });
    });
    return {
      page,
      calls,
      revokeElsewhere: () => (revoked = true),
      fail: (now: boolean) => (failing = now),
      lease: () => {
        const lease = page.lease();
        lease.acquire();
        return lease;
      },
    };
  };
  const KEY = `${ACCOUNT}/${GENERATION}`;

  it('switches accounts once for all chats, again after a failure, and again on the way back', async () => {
    const { lease, calls, fail } = setup();
    const [first, second] = [lease(), lease()];
    fail(true);
    await expect(
      first.activateAccountGeneration(ACCOUNT, GENERATION),
    ).rejects.toThrow('The cache could not be opened');
    fail(false);
    await Promise.all(
      [first, second].map((each) =>
        each.activateAccountGeneration(ACCOUNT, GENERATION),
      ),
    );
    await second.activateAccountGeneration(ACCOUNT, 'generation-2');
    await first.activateAccountGeneration(ACCOUNT, GENERATION);
    expect(calls).toEqual(['open', KEY, KEY, `${ACCOUNT}/generation-2`, KEY]);
  });

  it.each(['here', 'in another tab'])(
    'refuses an account signed out %s',
    async (where) => {
      const { lease, revokeElsewhere } = setup();
      const [chat, page] = [lease(), lease()];
      await chat.activateAccountGeneration(ACCOUNT, GENERATION);
      if (where === 'here') await page.revokeAccount(ACCOUNT, GENERATION);
      else {
        revokeElsewhere();
        expect(await chat.get(ACCOUNT, GENERATION, CHAT)).toBe(
          CONVERSATION_V2_PERSISTENCE_REVOKED,
        );
      }
      await expect(
        chat.activateAccountGeneration(ACCOUNT, GENERATION),
      ).rejects.toBeInstanceOf(ConversationV2GenerationRevokedError);
    },
  );

  it('closes with the last chat, opens again for the next, and refuses use before it is taken', async () => {
    const { page, lease, calls } = setup();
    const unused = page.lease();
    await expect(unused.get(ACCOUNT, GENERATION, CHAT)).rejects.toThrow(
      'before its lease was taken',
    );
    const [first, second] = [lease(), lease()];
    first.acquire();
    first.close();
    first.close();
    expect(calls).toEqual(['open']);
    second.close();
    expect(calls).toEqual(['open', 'close']);
    await lease().activateAccountGeneration(ACCOUNT, GENERATION);
    expect(calls).toEqual(['open', 'close', 'open', KEY]);
  });
});

it.each([
  ['holds a queued message once', 3],
  ['gives up', null],
])(
  '%s after answers to an edit were lost, asking three times as one request',
  async (_what, answerOn) => {
    const keys: string[] = [];
    const store = storeWith(
      async () => ({
        ...snapshot('5', []),
        capabilities: { queuedEditHold: true },
      }),
      cacheOf(),
      {
        ...NO_SENDS,
        editHold: async ({ input }) => {
          if (input.operation !== 'acquire') throw new Error('acquire only');
          keys.push(input.clientKey);
          if (keys.length !== answerOn)
            throw new ConversationTransportError('The answer was lost.', {
              uncertain: true,
              retryable: true,
            });
          return {
            protocolVersion: 2 as const,
            sessionId: SESSION,
            turnId: '77777777-7777-4777-8777-777777777777',
            holdId: '88888888-8888-4888-8888-888888888888',
            serverTime: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30_000).toISOString(),
          };
        },
      },
    );
    await store.start();
    const hold = store.createEditHold(
      '77777777-7777-4777-8777-777777777777',
      () => undefined,
    );
    const asked = Date.now();
    const acquired = hold.acquire();
    if (answerOn === null)
      await expect(acquired).rejects.toBeInstanceOf(ConversationTransportError);
    else await acquired;
    expect(keys).toEqual([keys[0], keys[0], keys[0]]);
    expect(Date.now() - asked).toBeGreaterThanOrEqual(980);
    hold.dispose();
    store.dispose();
  },
);
