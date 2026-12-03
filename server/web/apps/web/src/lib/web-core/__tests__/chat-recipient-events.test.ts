// Golden (CAN-6924): a shared chat's recipient reads that chat's task feed on
// the web core only when their core.chat.events scope names the chat, sees
// nothing of the task's other chats, and loses the stream once their access
// goes. The stream runs through the production push pump, access through the
// production chatInScope and chatViewerRecheck; only the share lookup
// (resolveCloudChatAccess), the session store, the container check and the
// feed's rows are faked.
jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));

const mockIds = {
  workspace: '00000000-0000-4000-8000-0000000000a1',
  root: '00000000-0000-4000-8000-0000000000c1',
  shared: '00000000-0000-4000-8000-0000000000c2',
  sibling: '00000000-0000-4000-8000-0000000000c3',
};

// An in-memory subscriptions table, enough for the pump to open, deliver and
// end a stream; and each chat's task (the shared and sibling chats are tabs
// of the root's task).
interface Row {
  id: number;
  externalId: string;
  connectionId: number;
  method: string;
  params: unknown;
  resumeEpoch: string;
  resumeSequence: bigint;
  maxInFlight: number;
  endedAt: Date | null;
  endFrame: unknown;
  firstItem: unknown;
}
const mockRows: Row[] = [];
jest.mock('@/lib/prisma', () => ({
  prisma: {
    $executeRaw: async () => 1,
    $transaction: async (ops: Promise<unknown>[]) => Promise.all(ops),
    webCoreSubscription: {
      deleteMany: async () => ({ count: 0 }),
      create: async ({ data }: { data: Partial<Row> }) => {
        const id = mockRows.length + 1;
        const row: Row = {
          id,
          externalId: `00000000-0000-4000-8000-00000000000${id}`,
          connectionId: 0,
          method: '',
          params: {},
          resumeEpoch: '',
          resumeSequence: BigInt(0),
          maxInFlight: 1,
          endedAt: null,
          endFrame: null,
          firstItem: null,
          ...data,
        };
        mockRows.push(row);
        return row;
      },
      findMany: async ({ where }: { where: { connectionId: number } }) =>
        mockRows.filter((row) => row.connectionId === where.connectionId),
      // Each write fills a field still unset, as the pump's guarded writes.
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: number };
        data: Record<string, unknown>;
      }) => {
        const row = mockRows.find(({ id }) => id === where.id);
        for (const [key, value] of Object.entries(data))
          if (row && Reflect.get(row, key) === null)
            Reflect.set(row, key, value);
        return { count: row ? 1 : 0 };
      },
      findUnique: async ({ where }: { where: { id: number } }) =>
        mockRows.find(({ id }) => id === where.id) ?? null,
      findFirst: async () => null,
    },
    cloudChat: {
      findUnique: async ({ where }: { where: { externalId: string } }) => ({
        taskChatExternalId:
          where.externalId === mockIds.root ? null : mockIds.root,
        createdAt: new Date(0),
      }),
    },
  },
}));
jest.mock('@/lib/realtime/pg-listener', () => ({
  WEB_CORE_PUSH_CHANNEL: 'web_core_pushes',
}));
jest.mock('@/lib/agent-actions/cloud-agent-backend', () => ({}));
jest.mock('@/lib/cloud/cloud-chat-actor', () => ({
  CloudChatActorInputError: class extends Error {},
}));
/** Core: the chat's event stream and its snapshot, fed by the test. */
const mockStreamEvents = jest.fn();
jest.mock('@/lib/agentic-core/core-facade', () => ({
  CoreApiError: class extends Error {},
  getCoreFacade: () => ({
    streamEvents: (...args: unknown[]) => mockStreamEvents(...args),
  }),
}));
const mockSnapshot = jest.fn();
jest.mock('@/lib/cloud/cloud-conversation-service', () => ({
  loadOwnedConversationSnapshot: (...args: unknown[]) => mockSnapshot(...args),
}));
jest.mock('@/lib/cloud/conversation-route-error', () => ({
  conversationRouteError: () => null,
}));
jest.mock('@/lib/feature-flags/cloud-agent-tasks', () => ({
  isCloudAgentTasksEnabledForChat: async () => false,
}));

/** The share: who may view the chat now, or null once it is revoked. */
const mockAccess = jest.fn();
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  resolveCloudChatAccess: (...args: unknown[]) => mockAccess(...args),
}));
/** The session store and the container's own check (its goldens' subject). */
const mockAuthority = { session: true, container: true };
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () =>
    mockAuthority.session
      ? { ok: true, user: { id: 9 } }
      : { ok: false, response: new Response(null, { status: 401 }) },
}));
jest.mock('@/lib/shared-containers/container-auth', () => ({
  createContainerAccessRevalidator:
    (
      _userId: number,
      _organization: string,
      _container: string,
      reauthenticate: () => Promise<boolean>,
    ) =>
    async () =>
      (await reauthenticate()) && mockAuthority.container,
}));

/** The task's committed batches, and the watcher the stream waits on. */
const mockFeed: {
  batches: {
    revision: number;
    chatId: string;
    changed: string[];
    coreMessageIds: string[];
    interactionIds: string[];
    occurredAt: Date;
  }[];
  wake: (() => void) | null;
} = { batches: [], wake: null };
const mockTitles: Record<string, string> = {};
jest.mock('@/lib/web-core/chat-feed', () => ({
  head: async () => mockFeed.batches.length,
  batches: async (_task: string, after: number, limit: number) =>
    mockFeed.batches.filter(({ revision }) => revision > after).slice(0, limit),
  chats: async (ids: readonly string[]) =>
    new Map(
      ids.map((id) => [
        id,
        {
          title: mockTitles[id] ?? null,
          modelId: null,
          createdAt: new Date(0),
          live: true,
          task: mockIds.root,
        },
      ]),
    ),
  followed: async (task: string) =>
    [mockIds.root, mockIds.shared, mockIds.sibling].map((chatId) => ({
      chatId,
      task,
      watermark: null,
    })),
  watch: () => ({
    next: (signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        mockFeed.wake = resolve;
        signal.addEventListener('abort', () => resolve(), { once: true });
      }),
    close: () => undefined,
  }),
}));
const mockFold = jest.fn();
jest.mock('@/lib/web-core/chat-session-status', () => ({
  foldCloudChatFromCore: (...args: unknown[]) => mockFold(...args),
}));

import { CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION } from '@canopy/protocol/canopy-core';
import { WEB_CORE_CHAT_LIVE_OPERATIONS } from '../chat-live';
import {
  CHAT_FEED_CURSOR_EPOCH,
  WEB_CORE_CHAT_EVENT_OPERATIONS,
} from '../chat-events';
import { openWebCoreSubscription, pumpWebCoreSubscriptions } from '../streams';
import { outcome, webCoreTestSession } from './outcome';

const SESSION = webCoreTestSession(9);
const { workspace: WS, root: ROOT, shared: SHARED, sibling: SIBLING } = mockIds;
const TASK = { projectId: WS, worktreeId: ROOT };
const OPERATIONS = {
  ...WEB_CORE_CHAT_EVENT_OPERATIONS,
  ...WEB_CORE_CHAT_LIVE_OPERATIONS,
};
const EVENTS = OPERATIONS['core.chat.events'];
/** Serve time, so a placeholder's time is the stream's and not the sibling's. */
const NOW = new Date('2026-12-01T12:00:00.000Z');

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

function access(chatId: string, isOwner: boolean) {
  return {
    chat: {
      chatId,
      workspaceId: WS,
      accountId: 'core-account-1',
      coreAgentSessionId: 'session-1',
      protocolVersion: 2,
    },
    actor: isOwner
      ? { isOwner: true, userId: 9, capabilities: ['VIEW', 'PROMPT'] }
      : {
          isOwner: false,
          userId: 9,
          organizationExternalId: 'org-1',
          containerExternalId: '00000000-0000-4000-8000-0000000000f1',
          capabilities: ['VIEW'],
        },
  };
}

function commit(chatId: string, changed: string[]): void {
  mockFeed.batches.push({
    revision: mockFeed.batches.length + 1,
    chatId,
    changed,
    coreMessageIds: [],
    interactionIds: [],
    occurredAt: new Date(mockFeed.batches.length + 1),
  });
}

/** Commits wake the stream, which the pump delivers. */
async function wakeFeed(): Promise<void> {
  mockFeed.wake?.();
  await settle();
}

/** Opens a stream on a connection and pumps it into `written`. */
async function subscribe(
  connectionId: number,
  scope: Record<string, string>,
  method = 'core.chat.events',
): Promise<{
  readonly written: { method: string; params: Record<string, unknown> }[];
  readonly stop: () => void;
}> {
  const connection = { id: connectionId, externalId: `conn-${connectionId}` };
  const opened = await OPERATIONS[method]?.handle({
    session: SESSION,
    params:
      method === 'core.chat.events'
        ? {
            scope,
            cursor: null,
            revision: CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION,
          }
        : { scope },
    connection: {
      ...connection,
      subscribe: (stream) => openWebCoreSubscription(connection, stream),
    },
  });
  expect(opened).toMatchObject({ acceptedCursor: null });
  const text: string[] = [];
  const controller = new AbortController();
  pumpWebCoreSubscriptions({
    connection,
    session: SESSION,
    streamOf: (served) => OPERATIONS[served]?.stream,
    write: (line) => text.push(line),
    signal: controller.signal,
  }).wake();
  await settle();
  return {
    get written() {
      return text.map((line) => JSON.parse(line.slice('data: '.length)));
    },
    stop: () => controller.abort(),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  // Only the clock is fixed; the pump and the streams keep real timers.
  jest.useFakeTimers({
    now: NOW,
    doNotFake: [
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'setImmediate',
      'clearImmediate',
      'nextTick',
      'queueMicrotask',
      'hrtime',
      'performance',
    ],
  });
  mockRows.length = 0;
  mockFeed.batches.length = 0;
  mockFeed.wake = null;
  mockAuthority.session = true;
  mockAuthority.container = true;
  Object.assign(mockTitles, {
    [ROOT]: 'Root',
    [SHARED]: 'Shared',
    [SIBLING]: 'Private sibling',
  });
});

afterEach(() => jest.useRealTimers());

describe('core.chat.events for a shared chat recipient (CAN-6924)', () => {
  it('a recipient opens the stream only by naming the shared chat', async () => {
    // Shared the root chat too, so the whole-task scope is refused by the
    // chat-naming guard, not by access.
    mockAccess.mockImplementation(async (_user: unknown, chatId: string) =>
      chatId === SHARED || chatId === ROOT ? access(chatId, false) : null,
    );
    // The whole task stays the owner's, and other chats are not found.
    for (const scope of [TASK, { ...TASK, chatId: SIBLING }])
      expect(
        await outcome(
          EVENTS?.handle({
            session: SESSION,
            params: {
              scope,
              cursor: null,
              revision: CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION,
            },
            connection: {
              id: 1,
              externalId: 'conn-1',
              subscribe: async () => 'unexpected',
            },
          }) ?? Promise.reject(new Error('unserved')),
        ),
      ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    expect(mockRows).toHaveLength(0);
  });

  it('a recipient is sent the shared chat alone, and nothing once the share is revoked between batches', async () => {
    mockAccess.mockResolvedValue(access(SHARED, false));
    const stream = await subscribe(2, { ...TASK, chatId: SHARED });

    commit(SHARED, ['title']);
    commit(SIBLING, ['title', 'core_events', 'task_chat_external_id']);
    await wakeFeed();
    expect(stream.written.map(({ method }) => method)).toEqual([
      'core.chat.events.item',
      'core.chat.events.item',
    ]);
    expect(stream.written[0]?.params.item).toMatchObject({
      revision: 1,
      changes: [
        {
          type: 'tab.metadata_patched',
          tabId: SHARED,
          patch: { title: 'Shared' },
        },
      ],
    });
    // The sibling's batch keeps the revisions contiguous and carries nothing
    // of the sibling: no id, title, time or count.
    const eventId = `${ROOT}:2`;
    expect(stream.written[1]?.params).toEqual({
      subscriptionId: mockRows[0]?.externalId,
      cursor: { daemonEpoch: CHAT_FEED_CURSOR_EPOCH, sequence: 2 },
      itemId: eventId,
      occurredAt: NOW.toISOString(),
      item: {
        schemaVersion: 1,
        eventId,
        occurredAt: NOW.toISOString(),
        projectId: WS,
        worktreeId: ROOT,
        baseRevision: 1,
        revision: 2,
        changes: [{ type: 'tab.metadata_patched', tabId: SHARED, patch: {} }],
      },
    });
    expect(JSON.stringify(stream.written)).not.toContain(SIBLING);
    expect(JSON.stringify(stream.written)).not.toContain('Private sibling');
    // The stream folds the shared chat alone, though the task follows three.
    expect(mockFold.mock.calls.map(([followed]) => followed.chatId)).toEqual([
      SHARED,
    ]);

    // Revoked between two batches: the next wake checks access in full again
    // and the stream ends unsent.
    mockAccess.mockResolvedValue(null);
    commit(SHARED, ['title']);
    await wakeFeed();
    expect(stream.written.slice(2)).toEqual([
      {
        jsonrpc: '2.0',
        method: 'core.chat.events.end',
        params: expect.objectContaining({
          cursor: { daemonEpoch: CHAT_FEED_CURSOR_EPOCH, sequence: 2 },
          outcome: 'error',
          error: expect.objectContaining({ kind: 'not_found' }),
        }),
      },
    ]);
    stream.stop();
  });

  it("a share revoked while the recipient's stream waits ends it before the first batch is sent", async () => {
    mockAccess.mockResolvedValue(access(SHARED, false));
    const stream = await subscribe(6, { ...TASK, chatId: SHARED });
    // Open, idle with no batches, revoked during the wait.
    mockAccess.mockResolvedValue(null);
    commit(SHARED, ['title']);
    await wakeFeed();
    expect(stream.written).toEqual([
      expect.objectContaining({
        method: 'core.chat.events.end',
        params: expect.objectContaining({
          cursor: { daemonEpoch: CHAT_FEED_CURSOR_EPOCH, sequence: 0 },
          outcome: 'error',
          error: expect.objectContaining({ kind: 'not_found' }),
        }),
      }),
    ]);
    stream.stop();
  });

  it("a recipient's item is withheld once their session or the container no longer vouches for them", async () => {
    // Replies coalesce by the clock, so it runs here.
    jest.useRealTimers();
    mockAccess.mockResolvedValue(access(SHARED, false));
    const stream = await subscribe(3, { ...TASK, chatId: SHARED });
    mockAuthority.session = false;
    commit(SHARED, ['title']);
    await wakeFeed();
    expect(stream.written).toEqual([
      expect.objectContaining({
        method: 'core.chat.events.end',
        params: expect.objectContaining({
          outcome: 'error',
          error: expect.objectContaining({ kind: 'not_found' }),
        }),
      }),
    ]);
    stream.stop();
  });

  it('the owner reads the whole task with no recheck, as before', async () => {
    mockAccess.mockResolvedValue(access(ROOT, true));
    const stream = await subscribe(4, TASK);
    commit(SHARED, ['title']);
    commit(SIBLING, ['title']);
    await wakeFeed();
    const checks = mockAccess.mock.calls.length;
    commit(ROOT, ['title']);
    await wakeFeed();
    expect(
      stream.written.map(({ params }) =>
        Reflect.get(Object(params.item), 'changes'),
      ),
    ).toEqual([
      [
        {
          type: 'tab.metadata_patched',
          tabId: SHARED,
          patch: { title: 'Shared' },
        },
      ],
      [
        {
          type: 'tab.metadata_patched',
          tabId: SIBLING,
          patch: { title: 'Private sibling' },
        },
      ],
      [{ type: 'tab.metadata_patched', tabId: ROOT, patch: { title: 'Root' } }],
    ]);
    // The owner's access is checked when the stream opens and starts, not
    // again on each wake.
    expect(mockAccess).toHaveBeenCalledTimes(checks);
    stream.stop();
  });

  it("a recipient's live reply streams to them, and ends unsent once the share no longer vouches for them", async () => {
    // Replies coalesce by the clock, so it runs here.
    jest.useRealTimers();
    mockAccess.mockResolvedValue(access(SHARED, false));
    const sourceKey = 'conversation-turn:turn-1';
    mockSnapshot.mockResolvedValue({
      snapshot: {
        streamResume: `stream:7:${encodeURIComponent(sourceKey)}:0`,
        activeExecution: {
          turnId: 'turn-1',
          sourceKey,
          userMessageId: 'prompt-1',
        },
      },
    });
    const encoder = new TextEncoder();
    let core: ReadableStreamDefaultController<Uint8Array> | undefined;
    mockStreamEvents.mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => {
            core = controller;
          },
        }),
      ),
    );
    const delta = async (textDelta: string): Promise<void> => {
      core?.enqueue(
        encoder.encode(
          `event: message.delta\ndata: ${JSON.stringify({ sourceKey, textDelta })}\n\n`,
        ),
      );
      await new Promise((r) => setTimeout(r, 200));
    };
    const stream = await subscribe(
      5,
      { workspaceId: WS, worktreeId: ROOT, chatId: SHARED },
      'core.chat.live.events',
    );
    await delta('Hi');
    expect(stream.written).toEqual([
      expect.objectContaining({
        method: 'core.chat.live.events.item',
        params: expect.objectContaining({
          item: expect.objectContaining({ kind: 'turn', text: 'Hi' }),
        }),
      }),
    ]);
    // The share is revoked mid-reply: its next item is withheld.
    mockAuthority.container = false;
    await delta(' there');
    expect(stream.written.slice(1)).toEqual([
      expect.objectContaining({
        method: 'core.chat.live.events.end',
        params: expect.objectContaining({
          outcome: 'error',
          error: expect.objectContaining({ kind: 'not_found' }),
        }),
      }),
    ]);
    expect(JSON.stringify(stream.written)).not.toContain('there');
    stream.stop();
  });
});
