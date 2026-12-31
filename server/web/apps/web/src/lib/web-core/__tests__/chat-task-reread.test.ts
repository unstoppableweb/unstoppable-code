import {
  createCoreCoworkStore,
  type CoreCoworkInvoker,
} from '@canopy/app-state/core-cowork';
import {
  CORE_CHAT_TASK_QUERY_DEFINITIONS,
  type CanopyErrorPayload,
  type CoreChatTask,
} from '@canopy/protocol/canopy-core';
import type {
  CloudChatSummary,
  CloudWorkspaceSummary,
} from '@/lib/cloud/cloud-service';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { WEB_CORE_CHAT_TASK_OPERATIONS } from '../chat-tasks';

const OWNER = 1;
const PROJECT = '11111111-1111-4111-8111-111111111111';
const SECOND = '11111111-1111-4111-8111-111111111112';
const id = (n: number) =>
  `22222222-2222-4222-8222-${String(n).padStart(12, '0')}`;

const sessionOf = (n: number) => `session-${String(n)}`;

const session: WebCoreSession = {
  auth: { kind: 'browser', sessionId: 7 },
  brandId: 'canopy',
  principalId: 'user:1',
  user: {
    id: OWNER,
    externalId: 'user-1',
    email: 'owner@example.com',
    name: 'Owner',
    emailVerified: true,
    image: null,
    role: 'USER',
    status: 'ACTIVE',
    twoFactorEnabled: false,
    isAnonymous: false,
    inviteLimit: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    personalOrganizationId: null,
    personalOrganizationExternalId: null,
    organizationExternalIds: [],
    organizationTeamExternalIds: [],
  },
  request: new Request('https://example.com'),
};

const chat = (
  n: number,
  task: string | null = null,
  protocolVersion: 1 | 2 = 2,
): CloudChatSummary => ({
  externalId: id(n),
  title: `Task ${String(n)}`,
  taskChatExternalId: task,
  modelDefinitionId: null,
  thinkingLevel: null,
  coreAgentSessionId: sessionOf(n),
  protocolVersion,
  createdAtMs: 1_000 + n,
});

const project = (
  externalId: string,
  chats: readonly CloudChatSummary[],
): CloudWorkspaceSummary => ({
  externalId,
  name: 'Project',
  description: null,
  color: null,
  coreSandboxId: null,
  createdAtMs: 0,
  retainedChatCount: 0,
  deletionRetentionDays: 30,
  chats,
});

const mockCloud = {
  chats: new Array<CloudChatSummary>(),
  second: new Array<CloudChatSummary>(),
  heads: new Map<string, { revision: number; changedAt: Date }>(),
  running: new Set<string>(),
  failing: new Set<string>(),
  coreReads: new Array<string>(),
  workspaces: (userId: number, workspaceId: string) =>
    [
      project(PROJECT, mockCloud.chats),
      project(SECOND, mockCloud.second),
    ].filter((row) => userId === OWNER && row.externalId === workspaceId),
};

jest.mock('@/lib/logger', () => ({ loggerFor: () => ({ warn: () => {} }) }));
jest.mock('@/lib/cloud/cloud-service', () => ({
  listWorkspaces: async (userId: number, workspaceId: string) =>
    mockCloud.workspaces(userId, workspaceId),
}));
jest.mock('@/lib/web-core/chat-feed', () => ({
  taskHeads: async () => mockCloud.heads,
}));
jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudWorkspace: {
      findUnique: async () => ({ account: { coreContextAccountId: 'core' } }),
    },
  },
}));
jest.mock('@/lib/agentic-core/core-facade', () => ({
  getCoreFacade: () => ({
    getAgentSession: async (_accountId: string, sessionId: string) => {
      mockCloud.coreReads.push(sessionId);
      if (mockCloud.failing.has(sessionId)) throw new Error('Core is down.');
      return mockCloud.running.has(sessionId) ? { activeTurnId: 'turn' } : {};
    },
  }),
}));

function createCloud(count: number) {
  mockCloud.chats = Array.from({ length: count }, (_, n) => chat(n));
  mockCloud.second = [];
  mockCloud.heads.clear();
  mockCloud.running.clear();
  mockCloud.failing.clear();
  mockCloud.coreReads = [];
  return mockCloud;
}

const list = async (params: unknown) =>
  CORE_CHAT_TASK_QUERY_DEFINITIONS['core.chat.task.list'].result.parse(
    await WEB_CORE_CHAT_TASK_OPERATIONS['core.chat.task.list'].handle({
      session,
      params,
    }),
  );

const fullList = async (
  workspaceId: string,
  cursor?: string,
): Promise<CoreChatTask[]> => {
  const page = await list({ scope: { workspaceId }, pageSize: 500, cursor });
  return page.nextCursor === null
    ? page.items
    : [...page.items, ...(await fullList(workspaceId, page.nextCursor))];
};

const facts = (
  tasks: readonly {
    readonly worktreeId: string;
    readonly title: string;
    readonly state: string;
    readonly updatedAt: string;
  }[],
) =>
  tasks.map(({ worktreeId, title, state, updatedAt }) => ({
    worktreeId,
    title,
    state,
    updatedAt,
  }));

const touch = (n: number): void => {
  const revision = (mockCloud.heads.get(id(n))?.revision ?? 0) + 1;
  mockCloud.heads.set(id(n), { revision, changedAt: new Date() });
};

type Server = 'current' | 'older' | 'rejects the filter' | 'ignores the filter';

const INVALID: CanopyErrorPayload = {
  kind: 'invalid_argument',
  message: 'Invalid core.chat.task.list params.',
  retry: { kind: 'never' },
};

const stores: ReturnType<typeof createCoreCoworkStore>[] = [];

async function openTab(server: Server) {
  let queue: unknown[] = [];
  const held: Promise<void>[] = [];
  let wake = (): void => {};
  let sequence = 0;
  const tab = { listCalls: 0 };
  const emit = (item: unknown): void => {
    sequence += 1;
    queue.push({
      kind: 'item',
      cursor: { daemonEpoch: 'epoch', sequence },
      item,
    });
    wake();
  };
  const invoker: CoreCoworkInvoker = {
    request: async (method, params) => {
      if (method === 'core.workspace.list')
        return {
          ok: true,
          value: {
            items: [PROJECT, SECOND].map((workspaceId) => ({
              workspaceId,
              name: 'Project',
              kind: 'cowork',
              createdAt: new Date(0).toISOString(),
              repositorySources: [],
              settings: {},
            })),
            nextCursor: null,
          },
        };
      if (method === 'core.chat.create') return new Promise<never>(() => {});
      if (method === 'core.chat.archive') {
        mockCloud.chats = mockCloud.chats.filter(
          (each) => each.externalId !== params.worktreeId,
        );
        return {
          ok: true,
          value: { commandId: 'archive', revision: 1, outcome: 'applied' },
        };
      }
      tab.listCalls += 1;
      const workspaceId = JSON.stringify(params).includes(SECOND)
        ? SECOND
        : PROJECT;
      const filtered = JSON.stringify(params).includes('worktreeIds');
      if (filtered && (server === 'older' || server === 'rejects the filter'))
        return { ok: false, error: INVALID };
      const value = await list(
        filtered && server === 'current'
          ? params
          : { ...params, scope: { workspaceId }, pageSize: 3 },
      );
      await held.shift();
      const { items, nextCursor } = value;
      return {
        ok: true,
        value: server === 'older' ? { items, nextCursor } : value,
      };
    },
    openStream: async () => {
      const own: unknown[] = [];
      queue = own;
      emit({ kind: 'resync' });
      return {
        next: async () => {
          while (own.length === 0)
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          return { done: false, value: own.shift() };
        },
        close: async () => {},
      };
    },
  };
  const store = createCoreCoworkStore({ repositoryTasks: true });
  stores.push(store);
  await store.getState().connect(invoker);
  await jest.advanceTimersByTimeAsync(300);
  const changedIn = (workspaceId: string, n: number): void => {
    emit({
      kind: 'task',
      workspaceId,
      worktreeId: id(n),
      batchId: String(sequence),
    });
  };
  return {
    tab,
    store,
    changedIn,
    changed: (...tasks: readonly number[]) => {
      for (const n of tasks) changedIn(PROJECT, n);
    },
    holdNextAnswer: () => {
      let release = (): void => {};
      held.push(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      return () => {
        release();
      };
    },
    reconnect: async () => {
      store.getState().disconnect('offline');
      await store.getState().connect(invoker);
    },
    resync: () => {
      emit({ kind: 'resync' });
    },
    rows: (workspaceId = PROJECT) =>
      store.getState().tasksByProject[`web-core:${workspaceId}`] ?? [],
  };
}

const settle = () => jest.advanceTimersByTimeAsync(300);

describe('a cloud task change on the web core (CAN-9913)', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: Date.parse('2026-12-28T12:00:00Z') });
  });
  afterEach(() => {
    for (const store of stores.splice(0))
      store.getState().disconnect('disabled');
    jest.useRealTimers();
  });

  it.each([5, 200, 600])(
    'reads the chats of the changed task only, in a project with %i tasks',
    async (count) => {
      const cloud = createCloud(count);
      cloud.chats.push(chat(900, id(3)));
      const { tab, changed, rows } = await openTab('current');
      tab.listCalls = 0;
      cloud.coreReads = [];
      cloud.running.add(sessionOf(900));
      touch(3);
      changed(3);
      await settle();
      expect(rows()).toHaveLength(count);
      expect(rows()[0]).toMatchObject({ worktreeId: id(3), state: 'running' });
      expect(tab.listCalls).toBe(1);
      expect(cloud.coreReads.sort()).toEqual([sessionOf(3), sessionOf(900)]);
      expect(facts(rows())).toEqual(facts(await fullList(PROJECT)));
    },
  );

  it('ends with the same tasks on a current, an older and a mixed server', async () => {
    const cloud = createCloud(8);
    const tabs = [
      await openTab('current'),
      await openTab('older'),
      await openTab('rejects the filter'),
      await openTab('ignores the filter'),
    ];
    const step = async (
      change: () => void,
      ...tasks: readonly number[]
    ): Promise<void> => {
      change();
      for (const n of tasks) touch(n);
      for (const tab of tabs) tab.changed(...tasks);
      await settle();
      const listed = facts(await fullList(PROJECT));
      for (const { rows, store } of tabs) {
        expect(facts(rows().filter((row) => row.deleted !== true))).toEqual(
          listed,
        );
        expect(store.getState().status).toBe('online');
      }
    };
    await step(() => cloud.running.add(sessionOf(2)), 2);
    await step(() => {
      cloud.chats = cloud.chats.filter((each) => each.externalId !== id(7));
      cloud.chats.push(chat(30));
    }, 3);
    await step(() => cloud.chats.push(chat(20)), 20);
    await step(() => cloud.chats.push(chat(40, null, 1)), 40);
    await step(() => cloud.running.add(sessionOf(40)), 3);
    await step(() => cloud.running.delete(sessionOf(40)), 3);
    await step(() => {
      cloud.running.add(sessionOf(5));
      cloud.failing.add(sessionOf(5));
    }, 5);
    await step(() => cloud.failing.clear(), 3);
    await step(() => {
      cloud.chats = cloud.chats.filter((each) => each.externalId !== id(4));
    }, 4);
    await step(
      () => {
        cloud.running.clear();
        cloud.chats = cloud.chats
          .filter((each) => each.externalId !== id(1))
          .map((each) =>
            each.externalId === id(5) ? { ...each, title: 'Renamed' } : each,
          );
      },
      1,
      2,
      5,
    );
    for (const { store } of tabs)
      store.getState().keepDeletedTask(PROJECT, id(6), 'Task 6');
    await step(() => {
      cloud.chats = cloud.chats.filter((each) => each.externalId !== id(6));
    }, 6);
    for (const { rows } of tabs)
      expect(rows()[0]).toMatchObject({ worktreeId: id(6), deleted: true });
    await step(() => {
      cloud.chats = cloud.chats.map((each) =>
        each.externalId === id(0) ? { ...each, title: 'Resynced' } : each,
      );
      for (const { resync } of tabs) resync();
    });
  });

  it('orders tasks that changed at the same time as the server does', async () => {
    createCloud(5);
    const { changed, rows } = await openTab('current');
    touch(1);
    touch(4);
    changed(4);
    await settle();
    changed(1);
    await settle();
    expect(rows().slice(0, 2)).toMatchObject([
      { worktreeId: id(1) },
      { worktreeId: id(4) },
    ]);
    expect(facts(rows())).toEqual(facts(await fullList(PROJECT)));
  });

  it('keeps a change that arrives while an earlier answer is on its way', async () => {
    const cloud = createCloud(5);
    const { changed, holdNextAnswer, rows } = await openTab('current');
    const release = holdNextAnswer();
    cloud.running.add(sessionOf(2));
    touch(2);
    changed(2);
    await settle();
    cloud.running.clear();
    touch(2);
    changed(2);
    await settle();
    release();
    await settle();
    expect(rows()[0]).toMatchObject({ worktreeId: id(2), state: 'idle' });
    expect(facts(rows())).toEqual(facts(await fullList(PROJECT)));
  });

  it('does not bring back a task archived here while an earlier answer is on its way', async () => {
    createCloud(5);
    const { changed, holdNextAnswer, rows, store } = await openTab('current');
    const release = holdNextAnswer();
    touch(1);
    changed(1);
    await settle();
    const archived = store.getState().archiveTask(PROJECT, id(1));
    await settle();
    release();
    await settle();
    await archived;
    expect(rows()).toHaveLength(4);
    expect(facts(rows())).toEqual(facts(await fullList(PROJECT)));
  });

  it('follows a task that moves to another project while it is read', async () => {
    const cloud = createCloud(5);
    cloud.second = [chat(50)];
    const { changed, changedIn, holdNextAnswer, rows } =
      await openTab('current');
    const release = holdNextAnswer();
    touch(2);
    changed(2);
    await settle();
    cloud.chats = cloud.chats.filter((each) => each.externalId !== id(2));
    cloud.second.push(chat(2));
    touch(2);
    changedIn(SECOND, 2);
    touch(3);
    changed(3);
    release();
    await settle();
    expect(rows()).toHaveLength(4);
    expect(facts(rows())).toEqual(facts(await fullList(PROJECT)));
    expect(rows(SECOND)).toHaveLength(2);
    expect(facts(rows(SECOND))).toEqual(facts(await fullList(SECOND)));
  });

  it('drops an answer that was on its way when the connection was replaced', async () => {
    const cloud = createCloud(5);
    const { changed, holdNextAnswer, reconnect, rows, store } =
      await openTab('current');
    const release = holdNextAnswer();
    cloud.running.add(sessionOf(2));
    touch(2);
    changed(2);
    await settle();
    cloud.running.clear();
    touch(2);
    await reconnect();
    release();
    await settle();
    expect(store.getState().status).toBe('online');
    expect(rows()[0]).toMatchObject({ worktreeId: id(2), state: 'idle' });
    expect(facts(rows())).toEqual(facts(await fullList(PROJECT)));
    touch(4);
    changed(4);
    await settle();
    expect(facts(rows())).toEqual(facts(await fullList(PROJECT)));
  });

  it('keeps a task that is still being created when an answer lacks it', async () => {
    createCloud(5);
    const { changed, rows, store } = await openTab('current');
    store.getState().beginTask(PROJECT, 'New task');
    touch(3);
    changed(3);
    await settle();
    const [first, ...others] = rows();
    expect(first).toMatchObject({ title: 'New task', creation: 'pending' });
    expect(facts(others)).toEqual(facts(await fullList(PROJECT)));
  });
});
