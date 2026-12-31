import { CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION } from '@canopy/protocol/canopy-core';
import {
  CHAT_FEED_CURSOR_EPOCH,
  WEB_CORE_CHAT_EVENT_OPERATIONS,
} from '../chat-events';
import { WEB_CORE_CHAT_LIVE_OPERATIONS } from '../chat-live';
import { openWebCoreSubscription, pumpWebCoreSubscriptions } from '../streams';
import { outcome, webCoreTestSession } from './outcome';

const WS = '00000000-0000-4000-8000-0000000000a1';
const ROOT = '00000000-0000-4000-8000-0000000000c1';
const SHARED = '00000000-0000-4000-8000-0000000000c2';
const SIBLING = '00000000-0000-4000-8000-0000000000c3';
const TITLES = new Map([
  [ROOT, 'Root'],
  [SHARED, 'Shared'],
  [SIBLING, 'Private sibling'],
]);

interface Row {
  id: number;
  externalId: string;
  connectionId: number;
  [field: string]: unknown;
}
const mockState: {
  rows: Row[];
  batches: { revision: number }[];
  wake: () => void;
  access: 'owner' | 'recipient' | 'none';
  signedIn: boolean;
  inContainer: boolean;
  folded: string[];
  reply: ReadableStream<Uint8Array> | null;
} = {
  rows: [],
  batches: [],
  wake: () => undefined,
  access: 'recipient',
  signedIn: true,
  inContainer: true,
  folded: [],
  reply: null,
};
const SOURCE_KEY = 'conversation-turn:turn-1';
const mockTask = () => ROOT;
const mockShare = () => [9, 'org-1', '00000000-0000-4000-8000-0000000000f1'];
const mockChats = (ids: readonly string[]) =>
  new Map(
    ids.map((id) => [
      id,
      {
        title: TITLES.get(id) ?? null,
        modelId: null,
        createdAt: new Date(0),
        live: true,
        task: ROOT,
      },
    ]),
  );
function mockAccess(chatId: string) {
  const { access } = mockState;
  if (access === 'none' || (access === 'recipient' && chatId === SIBLING))
    return null;
  return {
    chat: {
      chatId,
      workspaceId: WS,
      accountId: 'core-account-1',
      coreAgentSessionId: 'session-1',
      protocolVersion: 2,
    },
    actor:
      access === 'owner'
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

jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/prisma', () => ({
  prisma: {
    $executeRaw: async () => 1,
    $transaction: async (ops: Promise<unknown>[]) => Promise.all(ops),
    webCoreSubscription: {
      deleteMany: async () => ({ count: 0 }),
      create: async ({ data }: { data: Omit<Row, 'id' | 'externalId'> }) => {
        const id = mockState.rows.length + 1;
        const row: Row = {
          connectionId: 0,
          endedAt: null,
          endFrame: null,
          firstItem: null,
          ...data,
          id,
          externalId: `00000000-0000-4000-8000-00000000000${id}`,
        };
        mockState.rows.push(row);
        return row;
      },
      findMany: async () => mockState.rows,
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: number };
        data: object;
      }) => {
        const row = mockState.rows.find(({ id }) => id === where.id);
        for (const [key, value] of Object.entries(data))
          if (row?.[key] === null) row[key] = value;
        return { count: row ? 1 : 0 };
      },
      findUnique: async ({ where }: { where: { id: number } }) =>
        mockState.rows.find(({ id }) => id === where.id) ?? null,
      findFirst: async () => null,
    },
    cloudChat: {
      findUnique: async ({ where }: { where: { externalId: string } }) => ({
        taskChatExternalId: where.externalId === mockTask() ? null : mockTask(),
        createdAt: new Date(0),
      }),
    },
  },
}));
jest.mock('@/lib/realtime/pg-listener', () => ({}));
jest.mock('@/lib/agent-actions/cloud-agent-backend', () => ({}));
jest.mock('@/lib/cloud/cloud-chat-actor', () => ({
  CloudChatActorInputError: class extends Error {},
}));
jest.mock('@/lib/agentic-core/core-facade', () => ({
  CoreApiError: class extends Error {},
  getCoreFacade: () => ({
    streamEvents: async () => new Response(mockState.reply),
  }),
}));
jest.mock('@/lib/cloud/cloud-conversation-service', () => ({
  loadOwnedConversationSnapshot: async () => ({
    snapshot: {
      streamResume: `stream:7:${encodeURIComponent(SOURCE_KEY)}:0`,
      activeExecution: {
        turnId: 'turn-1',
        sourceKey: SOURCE_KEY,
        userMessageId: 'prompt-1',
      },
    },
  }),
}));
jest.mock('@/lib/cloud/conversation-route-error', () => ({
  conversationRouteError: () => null,
}));
jest.mock('@/lib/feature-flags/cloud-agent-tasks', () => ({
  isCloudAgentTasksEnabledForChat: async () => false,
}));
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  resolveCloudChatAccess: async (_user: unknown, chatId: string) =>
    mockAccess(chatId),
}));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () =>
    mockState.signedIn
      ? { ok: true, user: { id: 9 } }
      : { ok: false, response: new Response(null, { status: 401 }) },
}));
jest.mock('@/lib/shared-containers/container-auth', () => ({
  createContainerAccessRevalidator:
    (
      userId: number,
      organization: string,
      container: string,
      reauthenticate: () => Promise<boolean>,
    ) =>
    async () =>
      [userId, organization, container].join() === mockShare().join() &&
      (await reauthenticate()) &&
      mockState.inContainer,
}));
jest.mock('@/lib/web-core/chat-feed', () => ({
  head: async () => mockState.batches.length,
  batches: async (_task: string, after: number, limit: number) =>
    mockState.batches
      .filter(({ revision }) => revision > after)
      .slice(0, limit),
  chats: async (ids: readonly string[]) => mockChats(ids),
  followed: async (task: string) =>
    [...TITLES.keys()].map((chatId) => ({ chatId, task, watermark: null })),
  watch: () => ({
    next: (signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        mockState.wake = resolve;
        signal.addEventListener('abort', () => resolve(), { once: true });
      }),
    close: () => undefined,
  }),
}));
jest.mock('@/lib/web-core/chat-session-status', () => ({
  foldCloudChatFromCore: async ({ chatId }: { chatId: string }) => {
    mockState.folded.push(chatId);
  },
}));

const OPERATIONS = {
  ...WEB_CORE_CHAT_EVENT_OPERATIONS,
  ...WEB_CORE_CHAT_LIVE_OPERATIONS,
};
const TASK = { projectId: WS, worktreeId: ROOT };
const SHARED_CHAT = { ...TASK, chatId: SHARED };
const settle = (ms = 20): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function subscribe(
  method: 'core.chat.events' | 'core.chat.live.events',
  scope: object,
) {
  const connection = { id: 0, externalId: 'conn-0' };
  const operation = OPERATIONS[method];
  if (!operation) throw new Error('unserved');
  const opened = await outcome(
    Promise.resolve(
      operation.handle({
        session: webCoreTestSession(9),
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
      }),
    ),
  );
  const written: { method: string; params: Record<string, unknown> }[] = [];
  pumpWebCoreSubscriptions({
    connection,
    session: webCoreTestSession(9),
    streamOf: (served) => OPERATIONS[served]?.stream,
    write: (line) => written.push(JSON.parse(line.slice('data: '.length))),
    signal: pumping.signal,
  }).wake();
  await settle();
  return { opened, written };
}

async function change(chatId: string, changed = ['title']): Promise<void> {
  const revision = mockState.batches.length + 1;
  const batch = {
    revision,
    chatId,
    changed,
    coreMessageIds: [],
    interactionIds: [],
    occurredAt: new Date(revision),
  };
  mockState.batches.push(batch);
  mockState.wake();
  await settle();
}

const titled = (tabId: string) => ({
  item: expect.objectContaining({
    changes: [
      {
        type: 'tab.metadata_patched',
        tabId,
        patch: { title: TITLES.get(tabId) },
      },
    ],
  }),
});
const ended = (method: string, sequence?: number) => ({
  method: `${method}.end`,
  params: {
    outcome: 'error',
    error: { kind: 'not_found' },
    ...(sequence !== undefined && {
      cursor: { daemonEpoch: CHAT_FEED_CURSOR_EPOCH, sequence },
    }),
  },
});

let pumping: AbortController;
beforeEach(() => {
  pumping = new AbortController();
  Object.assign(mockState, {
    rows: [],
    batches: [],
    access: 'recipient',
    signedIn: true,
    inContainer: true,
    folded: [],
  });
});
afterEach(() => pumping.abort());

it('opens a task’s events to a recipient only for the chat shared with them', async () => {
  for (const scope of [TASK, { ...TASK, chatId: SIBLING }])
    expect((await subscribe('core.chat.events', scope)).opened).toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
    });
  expect(mockState.rows).toEqual([]);
});

it('sends a recipient nothing about the task’s other chats, not even when they changed', async () => {
  const before = Date.now();
  const { written } = await subscribe('core.chat.events', SHARED_CHAT);
  await change(SHARED);
  await change(SIBLING, ['title', 'core_events', 'task_chat_external_id']);
  expect(written).toMatchObject([
    { method: 'core.chat.events.item', params: titled(SHARED) },
    {
      method: 'core.chat.events.item',
      params: {
        cursor: { daemonEpoch: CHAT_FEED_CURSOR_EPOCH, sequence: 2 },
        item: {
          baseRevision: 1,
          revision: 2,
          changes: [{ type: 'tab.metadata_patched', tabId: SHARED, patch: {} }],
        },
      },
    },
  ]);
  const hidden = written[1]?.params;
  for (const at of [hidden?.occurredAt, Object(hidden?.item).occurredAt])
    expect(Date.parse(String(at))).toBeGreaterThanOrEqual(before);
  expect(JSON.stringify(written)).not.toMatch(
    new RegExp(`${SIBLING}|Private sibling`),
  );
  expect(new Set(mockState.folded)).toEqual(new Set([SHARED]));
});

it.each<[string, Partial<typeof mockState>]>([
  ['the share is revoked', { access: 'none' }],
  ['their session ends', { signedIn: false }],
  ['they lose the shared folder', { inContainer: false }],
])('ends a recipient’s events unsent once %s', async (_case, lost) => {
  const { written } = await subscribe('core.chat.events', SHARED_CHAT);
  await change(SHARED);
  Object.assign(mockState, lost);
  await change(SHARED);
  await change(SHARED);
  expect(written).toMatchObject([
    { params: titled(SHARED) },
    ended('core.chat.events', 1),
  ]);
});

it('sends the owner every chat of the task', async () => {
  mockState.access = 'owner';
  const { written } = await subscribe('core.chat.events', TASK);
  for (const chatId of [SHARED, SIBLING, ROOT]) await change(chatId);
  expect(written).toMatchObject(
    [SHARED, SIBLING, ROOT].map((chatId) => ({ params: titled(chatId) })),
  );
});

it('streams a live reply to a recipient, and ends it unsent once they lose access', async () => {
  let say = (_text: string): void => undefined;
  mockState.reply = new ReadableStream({
    start: (controller) => {
      say = (textDelta) =>
        controller.enqueue(
          new TextEncoder().encode(
            `event: message.delta\ndata: ${JSON.stringify({ sourceKey: SOURCE_KEY, textDelta })}\n\n`,
          ),
        );
    },
  });
  const { written } = await subscribe('core.chat.live.events', {
    workspaceId: WS,
    worktreeId: ROOT,
    chatId: SHARED,
  });
  say('Hi');
  await settle(200);
  mockState.inContainer = false;
  say(' there');
  await settle(200);
  expect(written).toMatchObject([
    {
      method: 'core.chat.live.events.item',
      params: { item: { kind: 'turn', text: 'Hi' } },
    },
    ended('core.chat.live.events'),
  ]);
  expect(JSON.stringify(written)).not.toContain('there');
});
