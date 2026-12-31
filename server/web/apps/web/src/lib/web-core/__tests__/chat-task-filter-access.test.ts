import '@/lib/cloud/cloud-service';
import '@/lib/web-core/chat-feed';
import {
  CORE_CHAT_TASK_LIST_MAX_WORKTREE_IDS,
  CORE_CHAT_TASK_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { WEB_CORE_CHAT_TASK_OPERATIONS } from '../chat-tasks';

type Row = Readonly<Record<string, unknown>>;

const isRow = (value: unknown): value is Row =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Date);

function matches(value: unknown, wanted: unknown): boolean {
  if (wanted === undefined) return true;
  if (!isRow(wanted)) return (value ?? null) === wanted;
  return Object.entries(wanted).every(([key, test]) => {
    if (key === 'OR')
      return Array.isArray(test) && test.some((each) => matches(value, each));
    if (key === 'in') return Array.isArray(test) && test.includes(value);
    if (key === 'some')
      return Array.isArray(value) && value.some((each) => matches(each, test));
    return isRow(value) && matches(value[key], test);
  });
}

const OWNER = 1;
const OTHER = 2;
const task = (n: number) =>
  `abcdabcd-2222-4222-8222-${String(n).padStart(12, '0')}`;
const project = (n: number) =>
  `abcdabcd-1111-4111-8111-${String(n).padStart(12, '0')}`;

const chat = (n: number, columns: Row = {}) => ({
  externalId: task(n),
  title: `Task ${String(n)}`,
  taskChatExternalId: null,
  modelDefinitionId: null,
  modelSelectionMode: 'MANUAL',
  thinkingLevel: null,
  fastMode: null,
  coreAgentSessionId: `session-${String(n)}`,
  protocolVersion: 2,
  createdAt: new Date(1_000 + n),
  archivedAt: null,
  purgedAt: null,
  provisioningState: 'READY',
  delegationClaimedAt: null,
  activeCapabilityBundleDigest: null,
  pendingCapabilityBundleDigest: null,
  pluginSelectionOverrides: null,
  catalogBrand: null,
  cloudWorktree: null,
  ...columns,
});

const organization = (
  members: readonly number[],
  deletedAt: Date | null = null,
) => ({
  ownerOrganizationId: 9,
  ownerOrganization: {
    externalId: project(9),
    deletedAt,
    users: members.map((userId) => ({ userId })),
  },
});

const row = (
  n: number,
  userId: number,
  chats: readonly ReturnType<typeof chat>[],
  columns: Row = {},
) => ({
  id: n,
  externalId: project(n),
  accountId: userId,
  account: { userId, coreContextAccountId: `core-${String(userId)}` },
  name: 'Project',
  description: null,
  color: null,
  coreSandboxId: null,
  executionKind: 'COWORK',
  temporary: false,
  ownerOrganizationId: null,
  ownerOrganization: null,
  defaultPluginSelections: null,
  defaultPluginSelectionsRevision: 0,
  createdAt: new Date(0),
  archivedAt: null,
  purgedAt: null,
  repositories: [],
  worktrees: [],
  _count: { chats: 0 },
  itemGroups: null,
  chats,
  ...columns,
});

const HOME = 1;
const SIDE = 2;
const TRASHED = 3;
const LEFT = 4;
const DISSOLVED = 5;
const TEAM = 6;
const THEIRS = 7;
const NOWHERE = 99;
const NO_TASK = 999;

const PROJECTS = [
  row(HOME, OWNER, [
    chat(11),
    chat(12),
    chat(13, { taskChatExternalId: task(11) }),
    chat(14, { archivedAt: new Date(5_000) }),
    chat(15, { archivedAt: new Date(5_000), purgedAt: new Date(6_000) }),
    chat(16, { provisioningState: 'PENDING' }),
    chat(17, { delegationClaimedAt: new Date(5_000) }),
  ]),
  row(SIDE, OWNER, [chat(21)]),
  row(TRASHED, OWNER, [chat(31)], { archivedAt: new Date(5_000) }),
  row(LEFT, OWNER, [chat(41)], organization([OTHER])),
  row(DISSOLVED, OWNER, [chat(51)], organization([OWNER], new Date(5_000))),
  row(TEAM, OWNER, [chat(61)], organization([OWNER, OTHER])),
  row(THEIRS, OTHER, [chat(71), chat(72)]),
];
const EVERY_TASK = PROJECTS.flatMap((each) =>
  each.chats.map((one) => one.externalId),
);

const mockSteps: string[] = [];
const mockDatabase = {
  projects: (where: unknown, chatsWhere: unknown) => {
    mockSteps.push('projects');
    return PROJECTS.filter((each) => matches(each, where)).map((each) => ({
      ...each,
      chats: each.chats.filter((one) => matches(one, chatsWhere)),
    }));
  },
  account: (where: unknown) => {
    mockSteps.push('account');
    return PROJECTS.find((each) => matches(each, where)) ?? null;
  },
  heads: () => {
    mockSteps.push('heads');
    return [];
  },
};

jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudWorkspace: {
      findMany: async (query: {
        where: unknown;
        include: { chats: { where: unknown } };
      }) => mockDatabase.projects(query.where, query.include.chats.where),
      findUnique: async (query: { where: unknown }) =>
        mockDatabase.account(query.where),
    },
    cloudChatFeedScope: { findMany: async () => mockDatabase.heads() },
  },
}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/realtime/pg-listener', () => ({
  ensureRealtimeListener: async () => undefined,
  setCloudChatFeedHandler: () => undefined,
}));
jest.mock('@/lib/agentic-core/core-facade', () => ({
  ...jest.requireActual('@/lib/agentic-core/core-facade'),
  getCoreFacade: () => ({
    getAgentSession: async (accountId: string, sessionId: string) => {
      mockSteps.push(`${accountId} ${sessionId}`);
      return {};
    },
  }),
}));
jest.mock('@/lib/cloud/cloud-work-owner', () => ({
  assertCloudWorkOwner: async () => undefined,
}));
jest.mock('@/lib/billing/model-library-access', () => ({
  createModelLibraryAccessResolver: () => async () => 'unlocked',
}));
jest.mock('@/lib/capability-setup/organization-layer', () => ({
  readOrganizationCapabilityLayer: async () => null,
}));
jest.mock('@/lib/capabilities/capability-blob-sync', () => ({
  syncCapabilityBundleBlobs: async () => undefined,
}));
jest.mock('@/lib/capabilities/capability-bundle-service', () => ({
  getCapabilityBundleDetailsByDigests: async () => new Map(),
}));

const sessionOf = (userId: number): WebCoreSession => ({
  auth: { kind: 'browser', sessionId: userId },
  brandId: 'canopy',
  principalId: `user:${String(userId)}`,
  user: {
    id: userId,
    externalId: `user-${String(userId)}`,
    email: `user-${String(userId)}@example.com`,
    name: 'Person',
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
});

async function ask(
  userId: number,
  projectId: string,
  worktreeIds?: readonly string[],
) {
  mockSteps.length = 0;
  const answer = CORE_CHAT_TASK_QUERY_DEFINITIONS[
    'core.chat.task.list'
  ].result.parse(
    await WEB_CORE_CHAT_TASK_OPERATIONS['core.chat.task.list'].handle({
      session: sessionOf(userId),
      params: {
        scope: {
          workspaceId: projectId,
          ...(worktreeIds === undefined ? {} : { worktreeIds }),
        },
      },
    }),
  );
  return { answer, steps: [...mockSteps] };
}

const idsOf = ({ answer }: Awaited<ReturnType<typeof ask>>) =>
  answer.items.map((each) => each.worktreeId).sort();

describe('who may see a task through the task filter (CAN-9913)', () => {
  it.each([
    ['of another account', 71],
    ["in the person's other project", 21],
    ['in the trash', 14],
    ['deleted for good', 15],
    ['that is still being set up', 16],
    ['that is a delegated chat', 17],
    ['that is a further chat of a listed task', 13],
    ['in a project in the trash', 31],
    ['in a project of an organization the person left', 41],
    ['in a project of a dissolved organization', 51],
  ])('answers a task %s like one that does not exist', async (_which, n) => {
    const missing = await ask(OWNER, project(HOME), [task(NO_TASK)]);
    expect(missing.answer).toEqual({
      items: [],
      nextCursor: null,
      recheckWorktreeIds: [],
      visibleWorktreeIds: [task(11), task(12)],
    });
    expect(await ask(OWNER, project(HOME), [task(n)])).toEqual(missing);
    expect(await ask(OWNER, project(HOME), [task(12), task(n)])).toEqual(
      await ask(OWNER, project(HOME), [task(12), task(NO_TASK)]),
    );
  });

  it.each([
    ['of another account', OWNER, THEIRS, 71],
    ['of the first account, for the second', OTHER, HOME, 11],
    ['in the trash', OWNER, TRASHED, 31],
    ['of an organization the person left', OWNER, LEFT, 41],
    ['of a dissolved organization', OWNER, DISSOLVED, 51],
    ["on a colleague's account", OTHER, TEAM, 61],
  ])(
    'answers a project %s like one that does not exist',
    async (_which, userId, hidden, n) => {
      const missing = await ask(userId, project(NOWHERE), [task(n)]);
      expect(missing.answer).toEqual({
        items: [],
        nextCursor: null,
        recheckWorktreeIds: [],
        visibleWorktreeIds: [],
      });
      expect(await ask(userId, project(hidden), [task(n)])).toEqual(missing);
    },
  );

  it.each([
    [OWNER, [11, 12, 21, 61]],
    [OTHER, [71, 72]],
  ])(
    'shows account %i the same tasks with every ID in the filter as without it',
    async (userId, own) => {
      const seen: string[] = [];
      for (const { externalId } of PROJECTS) {
        const full = await ask(userId, externalId);
        const filtered = await ask(userId, externalId, EVERY_TASK);
        expect(full.answer).not.toHaveProperty('visibleWorktreeIds');
        const { visibleWorktreeIds, ...rest } = filtered.answer;
        expect(rest).toEqual(full.answer);
        expect([...(visibleWorktreeIds ?? [])].sort()).toEqual(idsOf(full));
        expect(filtered.steps).toEqual(full.steps);
        seen.push(...idsOf(full));
      }
      expect(seen.sort()).toEqual(own.map(task));
    },
  );

  it('asks Core only about the chats of the named task, with the account of its project', async () => {
    const { steps } = await ask(OWNER, project(HOME), [task(11)]);
    expect(steps.filter((step) => step.startsWith('core-'))).toEqual([
      'core-1 session-11',
      'core-1 session-13',
    ]);
  });

  it('takes an ID twice, in capitals or malformed', async () => {
    const asked = await ask(OWNER, project(HOME), [
      task(11).toUpperCase(),
      task(11),
      'no-such-form',
    ]);
    expect(idsOf(asked)).toEqual([task(11)]);
  });

  it.each([
    ['no ID', []],
    ['an empty ID', ['']],
    [
      'too many IDs',
      Array.from({ length: CORE_CHAT_TASK_LIST_MAX_WORKTREE_IDS + 1 }, () =>
        task(11),
      ),
    ],
  ])('refuses a filter with %s and reads nothing', async (_which, ids) => {
    await expect(ask(OWNER, project(HOME), ids)).rejects.toMatchObject({
      payload: { kind: 'invalid_argument', retry: { kind: 'never' } },
    });
    expect(mockSteps).toEqual([]);
  });
});
