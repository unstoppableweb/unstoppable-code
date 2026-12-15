/**
 * core.sharing.chats.* on the web core (CAN-6046): the shared-with-me and
 * shared-by-me cloud chat lists answer from the REST shared-container
 * services, so the rows, eligibility and capabilities match REST.
 */
import {
  CORE_FEEDBACK_INSTRUCTION_DEFINITIONS,
  CORE_FEEDBACK_QUERY_DEFINITIONS,
  SharedByMeChatsListResultSchema,
  SharedWithMeChatsListResultSchema,
} from '@canopy/protocol/canopy-core';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { outcome, webCoreTestSession } from './outcome';

const ORG_ID = 7;
const ORG_EXTERNAL_ID = '6f1c1b1e-0000-4000-8000-000000000007';
const CALLER_ID = 41;
const OWNER_ID = 42;
const OWNER_EXTERNAL_ID = '6f1c1b1e-0000-4000-8000-000000000042';

const mockEnsurePersonal = jest.fn();
const mockSharingEnabled = jest.fn<Promise<boolean>, [number]>();
const mockOwnersWithTasks = jest.fn<Promise<ReadonlySet<number>>, [number[]]>();
const mockRequireMembership = jest.fn();
const mockGrantFindMany = jest.fn();
const mockContainerFindMany = jest.fn();
const mockCloudChatFindMany = jest.fn();
const mockOrganizationUserFindMany = jest.fn();
const mockOrganizationConfig = jest.fn();
// core.feedback.* (CAN-4171 B3c), below.
const mockRecord = jest.fn();
const mockAttach = jest.fn();
const mockDelete = jest.fn();
const mockStoredForMessage = jest.fn();
const mockList = jest.fn();
const mockSearchAllowed = jest.fn();
const mockRateLimit = jest.fn();
const mockRecordFact = jest.fn();

jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/feature-flags/cloud-chat-sharing', () => ({
  isCloudChatSharingEnabledForUserId: (userId: number) =>
    mockSharingEnabled(userId),
}));
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  cloudChatOwnersWithAgentTasks: (owners: number[]) =>
    mockOwnersWithTasks(owners),
}));
jest.mock('@/lib/teams/team-service', () => {
  class TeamServiceError extends Error {
    constructor(
      readonly status: number,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    TeamServiceError,
    requireMembership: (...args: unknown[]) => mockRequireMembership(...args),
  };
});
jest.mock('@/lib/teams/personal-organization', () => ({
  ensurePersonalOrganization: (...args: unknown[]) =>
    mockEnsurePersonal(...args),
}));
jest.mock('@/lib/prisma', () => ({
  prisma: {
    sharedContainerGrant: {
      findMany: (args: unknown) => mockGrantFindMany(args),
    },
    sharedContainer: {
      findMany: (args: unknown) => mockContainerFindMany(args),
    },
    cloudChat: { findMany: (args: unknown) => mockCloudChatFindMany(args) },
    organizationUser: {
      findMany: (args: unknown) => mockOrganizationUserFindMany(args),
    },
    organizationConfig: {
      findFirst: (args: unknown) => mockOrganizationConfig(args),
    },
  },
}));
jest.mock('@/lib/feedback/turn-feedback-service', () => ({
  recordTurnFeedback: (...args: unknown[]) => mockRecord(...args),
  attachTurnFeedbackDetail: (...args: unknown[]) => mockAttach(...args),
  deleteTurnFeedback: (...args: unknown[]) => mockDelete(...args),
  turnFeedbackStoredForMessage: (...args: unknown[]) =>
    mockStoredForMessage(...args),
  listTurnFeedbackForChat: (...args: unknown[]) => mockList(...args),
}));
jest.mock('@/lib/memory/config', () => ({
  isMemorySearchAllowed: (...args: unknown[]) => mockSearchAllowed(...args),
}));
jest.mock('@/lib/memory/rate-limit', () => ({
  consumeMemoryFeedbackRateLimit: (...args: unknown[]) =>
    mockRateLimit(...args),
}));
jest.mock('@/lib/memory/feedback', () => ({
  recordFactFeedback: (...args: unknown[]) => mockRecordFact(...args),
}));

// Imported after the mocks.
// eslint-disable-next-line import/first
import { TeamServiceError } from '@/lib/teams/team-service';
// eslint-disable-next-line import/first
import { listSharedWithMe } from '@/lib/shared-containers/container-service';
// eslint-disable-next-line import/first
import { TeamServiceError as MembershipError } from '@/lib/teams/team-permissions';
// eslint-disable-next-line import/first
import { recordConnectionFactFeedback } from '@/lib/memory/connection-feedback';
// eslint-disable-next-line import/first
import { callWebCoreOperation } from '@/lib/web-core/in-process';
// eslint-disable-next-line import/first
import { WEB_CORE_KEY_REUSED_MESSAGE } from '@/lib/web-core/operations';
// eslint-disable-next-line import/first
import {
  webCoreGrants,
  webCoreManifestOperations,
  webCoreUnavailableOperations,
} from '@/lib/web-core/manifest';

function container(n: number, overrides: Record<string, unknown> = {}) {
  const id = `00000000-0000-4000-8000-00000000000${n}`;
  return {
    id: n,
    externalId: id,
    organizationId: ORG_ID,
    ownerUserId: OWNER_ID,
    containerType: 'CLOUD_CHAT',
    title: `Container ${n}`,
    revision: 1,
    createdAt: new Date(`2026-11-0${n}T10:00:00Z`),
    updatedAt: new Date(`2026-11-0${n}T11:00:00Z`),
    ownerUser: {
      externalId: OWNER_EXTERNAL_ID,
      name: 'Account Name',
      image: null,
    },
    ownerMembership: {
      organization: { externalId: ORG_EXTERNAL_ID, name: 'Acme' },
    },
    worktree: null,
    cloudChat: {
      externalId: `10000000-0000-4000-8000-00000000000${n}`,
      title: `Chat ${n}`,
      provisioningState: 'READY',
      archivedAt: null,
      purgedAt: null,
      workspace: {
        externalId: '20000000-0000-4000-8000-000000000001',
        name: 'Web',
      },
    },
    ...overrides,
  };
}

function grant(n: number, capabilities: string[] = ['VIEW', 'PROMPT']) {
  const record = container(n);
  return {
    externalId: `30000000-0000-4000-8000-00000000000${n}`,
    updatedAt: record.updatedAt,
    capabilities,
    container: record,
  };
}

const testSession = webCoreTestSession(CALLER_ID);
const session = {
  ...testSession,
  user: { ...testSession.user, status: 'ACTIVE' },
};
const params = { organizationId: ORG_EXTERNAL_ID };

type ListRequest = {
  organizationId: string;
  cursor?: string;
  revision?: number;
};

const WITH_ME = 'core.sharing.chats.sharedWithMe.list';
const BY_ME = 'core.sharing.chats.sharedByMe.list';

/**
 * A call through the production dispatcher: the served handler map, the
 * session's grants and `available`, then the published result schema.
 */
function call(
  method: typeof WITH_ME | typeof BY_ME,
  request: ListRequest = params,
  caller: WebCoreSession = session,
) {
  return callWebCoreOperation(
    caller,
    method,
    request,
    method === WITH_ME
      ? SharedWithMeChatsListResultSchema
      : SharedByMeChatsListResultSchema,
  );
}

async function withMe(request: ListRequest = params) {
  return SharedWithMeChatsListResultSchema.parse(await call(WITH_ME, request));
}

async function byMe() {
  return SharedByMeChatsListResultSchema.parse(await call(BY_ME));
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRequireMembership.mockResolvedValue({ orgId: ORG_ID });
  mockSharingEnabled.mockResolvedValue(true);
  mockOwnersWithTasks.mockResolvedValue(new Set());
  mockCloudChatFindMany.mockResolvedValue([]);
  mockOrganizationUserFindMany.mockResolvedValue([]);
  mockOrganizationConfig.mockResolvedValue(null);
});

function grantQuery() {
  return mockGrantFindMany.mock.calls[0]?.[0];
}

describe('core.sharing.chats.sharedWithMe.list', () => {
  it('lists cloud chats only, from eligible owners, newest grant first', async () => {
    mockGrantFindMany.mockResolvedValue([grant(1)]);
    const answer = await outcome(call(WITH_ME));
    expect(answer.ok).toBe(true);
    const where = grantQuery().where;
    // Only the cloud chat arm: no worktree or cowork shares.
    expect(where.container.OR).toHaveLength(1);
    expect(where.container.OR[0]).toMatchObject({
      containerType: 'CLOUD_CHAT',
      ownerUserId: { not: CALLER_ID },
      // A stored grant whose owner is deactivated, a guest, lost the
      // publishing role or left the organization is never read.
      ownerMembership: {
        is: {
          user: {
            status: 'ACTIVE',
            isAnonymous: false,
            role: { in: ['DEVELOPER', 'ADMIN'] },
            organizationUsers: { some: { organizationId: ORG_ID } },
          },
        },
      },
      cloudChat: {
        archivedAt: null,
        purgedAt: null,
        workspace: { archivedAt: null, purgedAt: null },
      },
    });
    expect(where).toMatchObject({
      organizationId: ORG_ID,
      audience: 'ORGANIZATION',
      recipientUserId: CALLER_ID,
    });
    expect(grantQuery().orderBy).toEqual([
      { updatedAt: 'desc' },
      { externalId: 'desc' },
    ]);
  });

  it('is a pure read: it writes no Personal organization', async () => {
    mockGrantFindMany.mockResolvedValue([grant(1)]);
    expect((await outcome(call(WITH_ME))).ok).toBe(true);
    expect(mockEnsurePersonal).not.toHaveBeenCalled();
  });

  it('returns the owner by organization name, the project and the Core session', async () => {
    mockGrantFindMany.mockResolvedValue([grant(1), grant(2)]);
    mockOrganizationUserFindMany.mockResolvedValue([
      {
        userId: OWNER_ID,
        nameOverride: 'Org Name',
        imageOverride: null,
        user: {
          externalId: OWNER_EXTERNAL_ID,
          name: 'Account Name',
          image: null,
        },
      },
    ]);
    mockCloudChatFindMany.mockResolvedValue([
      {
        externalId: '10000000-0000-4000-8000-000000000001',
        coreAgentSessionId: 'session-1',
        protocolVersion: 2,
      },
      {
        externalId: '10000000-0000-4000-8000-000000000002',
        coreAgentSessionId: '',
        protocolVersion: 1,
      },
    ]);
    expect(await withMe()).toEqual({
      chats: [
        {
          containerId: '00000000-0000-4000-8000-000000000001',
          chatId: '10000000-0000-4000-8000-000000000001',
          organizationId: ORG_EXTERNAL_ID,
          title: 'Chat 1',
          createdAt: '2026-11-01T10:00:00.000Z',
          capabilities: ['VIEW', 'PROMPT'],
          owner: { userId: OWNER_EXTERNAL_ID, name: 'Org Name' },
          workspace: {
            id: '20000000-0000-4000-8000-000000000001',
            name: 'Web',
          },
          sessionId: 'session-1',
          protocolVersion: 2,
        },
        expect.objectContaining({
          chatId: '10000000-0000-4000-8000-000000000002',
          // Not provisioned yet, and a version 1 chat is still listed.
          sessionId: null,
          protocolVersion: 1,
        }),
      ],
      nextCursor: null,
    });
    // One batched read each for the page, never one per row.
    expect(mockCloudChatFindMany).toHaveBeenCalledTimes(1);
    expect(mockOrganizationUserFindMany).toHaveBeenCalledTimes(1);
  });

  it('names each chat’s task at revision 2 only, the scope a recipient’s chat operations take (CAN-6924)', async () => {
    const tab = '10000000-0000-4000-8000-000000000002';
    const root = '10000000-0000-4000-8000-000000000009';
    mockGrantFindMany.mockResolvedValue([grant(1), grant(2)]);
    mockCloudChatFindMany.mockResolvedValue([
      {
        externalId: '10000000-0000-4000-8000-000000000001',
        coreAgentSessionId: 'session-1',
        protocolVersion: 2,
        taskChatExternalId: null,
      },
      {
        externalId: tab,
        coreAgentSessionId: 'session-2',
        protocolVersion: 2,
        taskChatExternalId: root,
      },
    ]);
    const tasks = async (request: ListRequest) =>
      Object.fromEntries(
        (await withMe(request)).chats.map((chat) => [
          chat.chatId,
          chat.worktreeId,
        ]),
      );
    // A root chat is its own task; a tab names its root.
    expect(await tasks({ ...params, revision: 2 })).toEqual({
      '10000000-0000-4000-8000-000000000001':
        '10000000-0000-4000-8000-000000000001',
      [tab]: root,
    });
    // Revision 1 rows are unchanged, so a reader before it still parses them.
    expect(await tasks(params)).toEqual({
      '10000000-0000-4000-8000-000000000001': undefined,
      [tab]: undefined,
    });
  });

  it('lists a PROMPT grant as VIEW while sharing is off or the owner has background tasks on', async () => {
    mockGrantFindMany.mockResolvedValue([grant(1)]);
    mockSharingEnabled.mockResolvedValue(false);
    expect((await withMe()).chats[0]?.capabilities).toEqual(['VIEW']);

    mockSharingEnabled.mockResolvedValue(true);
    mockOwnersWithTasks.mockResolvedValue(new Set([OWNER_ID]));
    expect((await withMe()).chats[0]?.capabilities).toEqual(['VIEW']);
  });

  it('pages by the grant: 20 by default, and the cursor round-trips', async () => {
    mockGrantFindMany.mockResolvedValue(
      Array.from({ length: 21 }, () => grant(1)),
    );
    const first = await withMe();
    expect(grantQuery().take).toBe(21);
    expect(first.chats).toHaveLength(20);
    expect(first.nextCursor).toEqual(expect.any(String));

    mockGrantFindMany.mockClear();
    mockGrantFindMany.mockResolvedValue([]);
    await withMe({ ...params, cursor: first.nextCursor ?? '' });
    expect(grantQuery().where.OR).toEqual([
      { updatedAt: { lt: new Date('2026-11-01T11:00:00Z') } },
      {
        updatedAt: new Date('2026-11-01T11:00:00Z'),
        externalId: { lt: '30000000-0000-4000-8000-000000000001' },
      },
    ]);
  });

  it('refuses a malformed cursor instead of restarting at the first page', async () => {
    const answer = await outcome(
      call(WITH_ME, { ...params, cursor: 'not-a-cursor' }),
    );
    expect(answer).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument' },
    });
    expect(mockGrantFindMany).not.toHaveBeenCalled();
  });

  it('lists nothing while the organization policy keeps shared items from its members', async () => {
    mockGrantFindMany.mockResolvedValue([grant(1)]);
    // Member data sharing is enforced with transcripts not synced: opening any
    // of these chats is refused, so none is listed either.
    mockOrganizationConfig.mockResolvedValue({
      allowExternalContainerSharing: false,
      enforceMemberDataSharing: true,
      enforceSyncTranscripts: false,
      enforceSyncPlans: true,
      enforceSyncMetadata: true,
      enforceSyncSummaries: true,
    });
    expect(await withMe()).toEqual({ chats: [], nextCursor: null });
    expect(mockOrganizationConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organization: { externalId: ORG_EXTERNAL_ID } },
      }),
    );
  });

  it('answers not_found for an organization the caller is not a member of', async () => {
    mockRequireMembership.mockRejectedValue(
      new TeamServiceError(404, 'Organization not found'),
    );
    const answer = await outcome(call(WITH_ME));
    expect(answer).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    expect(mockGrantFindMany).not.toHaveBeenCalled();
  });
});

describe('core.sharing.chats.sharedByMe.list', () => {
  it('lists the caller’s cloud chat shares with one grouped recipient count', async () => {
    const stored = [
      container(1, { ownerUserId: CALLER_ID }),
      container(2, { ownerUserId: CALLER_ID }),
      // Another member's share in the same organization.
      container(3),
    ];
    mockContainerFindMany.mockImplementation(
      async (args: { select?: unknown; where: { ownerUserId?: number } }) =>
        args.select === undefined
          ? stored.filter(
              ({ ownerUserId }) => ownerUserId === args.where.ownerUserId,
            )
          : [
              {
                externalId: '00000000-0000-4000-8000-000000000001',
                _count: { grants: 2, pendingInvites: 0, dismissals: 1 },
              },
            ],
    );
    expect(await byMe()).toEqual({
      chats: [
        {
          containerId: '00000000-0000-4000-8000-000000000001',
          chatId: '10000000-0000-4000-8000-000000000001',
          organizationId: ORG_EXTERNAL_ID,
          // Grants, pending invites and dismissals, as the recipients list.
          recipientCount: 3,
        },
        expect.objectContaining({ recipientCount: 0 }),
      ],
      nextCursor: null,
    });
    const [list, counts] = mockContainerFindMany.mock.calls.map(
      ([args]) => args,
    );
    expect(mockContainerFindMany).toHaveBeenCalledTimes(2);
    // Cloud chats only, from an owner who can still share them.
    expect(list.where.OR).toEqual([
      expect.objectContaining({
        containerType: 'CLOUD_CHAT',
        ownerMembership: {
          is: {
            user: expect.objectContaining({
              status: 'ACTIVE',
              organizationUsers: { some: { organizationId: ORG_ID } },
            }),
          },
        },
      }),
    ]);
    expect(counts).toEqual({
      where: {
        externalId: {
          in: [
            '00000000-0000-4000-8000-000000000001',
            '00000000-0000-4000-8000-000000000002',
          ],
        },
      },
      select: {
        externalId: true,
        _count: {
          select: { grants: true, pendingInvites: true, dismissals: true },
        },
      },
    });
  });

  it('counts no recipients while the organization policy keeps their list from the owner, and keeps the shares', async () => {
    mockContainerFindMany.mockImplementation(
      async (args: { select?: unknown; where: { ownerUserId?: number } }) =>
        args.select === undefined
          ? [container(1, { ownerUserId: CALLER_ID })]
          : [
              {
                externalId: '00000000-0000-4000-8000-000000000001',
                _count: { grants: 2, pendingInvites: 0, dismissals: 1 },
              },
            ],
    );
    mockOrganizationConfig.mockResolvedValue({
      allowExternalContainerSharing: false,
      enforceMemberDataSharing: true,
      enforceSyncTranscripts: false,
      enforceSyncPlans: true,
      enforceSyncMetadata: true,
      enforceSyncSummaries: true,
    });
    expect(await byMe()).toEqual({
      chats: [
        expect.objectContaining({
          containerId: '00000000-0000-4000-8000-000000000001',
          recipientCount: 0,
        }),
      ],
      nextCursor: null,
    });
  });
});

describe('through the served manifest', () => {
  it('lists both operations as available to a browser session', async () => {
    const grants = webCoreGrants(session.principalId, session.auth);
    const operations = webCoreManifestOperations(
      grants,
      await webCoreUnavailableOperations(session),
      false,
    ).map(({ name }) => name);
    expect(operations).toEqual(expect.arrayContaining([WITH_ME, BY_ME]));
  });

  it('refuses a desktop key and an agent session the grant, and a guest the operation', async () => {
    for (const kind of ['desktop-key', 'agent-chat'] as const) {
      const caller = { ...session, auth: { kind } } as never;
      for (const method of [WITH_ME, BY_ME] as const) {
        expect(await outcome(call(method, params, caller))).toMatchObject({
          ok: false,
          error: { kind: 'permission_denied' },
        });
      }
    }
    const guest = { ...session, user: { ...session.user, isAnonymous: true } };
    expect(await outcome(call(WITH_ME, params, guest))).toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    expect(mockGrantFindMany).not.toHaveBeenCalled();
    expect(mockContainerFindMany).not.toHaveBeenCalled();
  });
});

describe('REST', () => {
  it('lists the same cloud chat shares as the catalog, and no retired worktree or Cowork share (CAN-10121)', async () => {
    mockGrantFindMany.mockResolvedValue([]);
    await listSharedWithMe(
      {
        id: CALLER_ID,
        status: 'ACTIVE',
        isAnonymous: false,
        organizationIds: [ORG_ID],
      } as never,
      ORG_EXTERNAL_ID,
    );
    const where = grantQuery().where;
    expect(where.container.OR).toHaveLength(1);
    expect(where.container.OR[0]).toMatchObject({
      containerType: 'CLOUD_CHAT',
    });
  });
});

/**
 * core.feedback.* on the web core (CAN-4171 B3c): a person's own turn and
 * memory feedback over the hosted services the REST routes use. Only a
 * signed-in browser session or desktop key reaches it; memory feedback keeps
 * the MCP tool's membership, memory search and rate-limit gates.
 */
describe('core.feedback.* (CAN-4171 B3c)', () => {
  /** The stored turn feedback rows, for the real `deleteMany` predicate. */
  let storedRows: Record<string, unknown>[] = [];
  const { prisma: mockedPrisma } = jest.requireMock<{
    prisma: Record<string, unknown>;
  }>('@/lib/prisma');

  beforeAll(() => {
    // These rows only: an in-memory turnFeedback `deleteMany` on the file's
    // prisma double, removing every row matching all `where` fields.
    mockedPrisma.turnFeedback = {
      findFirst: ({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(
          storedRows.find((row) =>
            Object.entries(where).every(([key, value]) => row[key] === value),
          ) ?? null,
        ),
      findUnique: ({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(
          storedRows.find((row) =>
            Object.entries(where).every(([key, value]) => row[key] === value),
          ) ?? null,
        ),
      delete: ({ where }: { where: { id: unknown } }) => {
        storedRows = storedRows.filter((row) => row.id !== where.id);
        return Promise.resolve({});
      },
      deleteMany: ({ where }: { where: Record<string, unknown> }) => {
        const kept = storedRows.filter((row) =>
          Object.entries(where).some(([key, value]) => row[key] !== value),
        );
        const count = storedRows.length - kept.length;
        storedRows = kept;
        return Promise.resolve({ count });
      },
    };
  });

  afterAll(() => {
    delete mockedPrisma.turnFeedback;
    delete mockedPrisma.$queryRaw;
    delete mockedPrisma.$executeRaw;
    delete mockedPrisma.$transaction;
    delete mockedPrisma.memorySearchLog;
    delete mockedPrisma.memoryFactFeedback;
  });

  // The real withIdempotency runs over this port, which only models its SQL
  // storage, as cloud-memory-policy.test.ts's receipt port does: the helper
  // owns digesting, claims, key-reuse refusal, release and replay.
  interface ReceiptSql {
    readonly strings: readonly string[];
    readonly values: readonly unknown[];
  }
  const receipts = new Map<
    string,
    { id: number; paramsDigest: unknown; outcome: unknown }
  >();
  let receiptIds = 0;
  /** Claim inserts tried, taken or not: an ineligible call tries none. */
  let claimInserts = 0;
  function receiptQuery(query: ReceiptSql): unknown[] {
    const sql = query.strings.join('?');
    const key = JSON.stringify(query.values.slice(0, 3));
    const known = receipts.get(key);
    if (sql.includes('INSERT INTO "web_core_idempotency_records"')) {
      claimInserts += 1;
      if (known) return [];
      receiptIds += 1;
      const row = {
        id: receiptIds,
        paramsDigest: query.values[3],
        outcome: null,
      };
      receipts.set(key, row);
      return [{ id: row.id }];
    }
    return known
      ? [{ paramsDigest: known.paramsDigest, outcome: known.outcome }]
      : [];
  }
  function receiptExecute(query: ReceiptSql): number {
    const sql = query.strings.join('?');
    if (sql.includes('SET "outcome"')) {
      for (const row of receipts.values()) {
        if (row.id === query.values[2] && typeof query.values[0] === 'string') {
          row.outcome = JSON.parse(query.values[0]);
          return 1;
        }
      }
      return 0;
    }
    if (sql.includes('DELETE') && sql.includes('"id" =')) {
      for (const [key, row] of receipts) {
        if (row.id === query.values[0] && row.outcome === null)
          receipts.delete(key);
      }
    }
    return 1;
  }
  beforeAll(() => {
    mockedPrisma.$queryRaw = async (query: ReceiptSql) => receiptQuery(query);
    mockedPrisma.$executeRaw = async (query: ReceiptSql) =>
      receiptExecute(query);
  });
  beforeEach(() => {
    receipts.clear();
    claimInserts = 0;
  });

  // Memory feedback rows and a transaction that commits like Postgres: its
  // writes (the insert and the stored answer) are buffered and applied only
  // when the callback resolves, so a throw rolls both back. The faults fail
  // the answer's store, the commit itself, or the reply after a commit.
  interface FactRow {
    readonly organizationId: number;
    readonly userId: number;
    readonly searchId: string;
    readonly factId: string;
    readonly rating: 'LIKE' | 'DISLIKE' | null;
    readonly comment: string | null;
    readonly createdAt: Date;
  }
  let factRows: FactRow[] = [];
  const faults = {
    failAnswerStore: false,
    failCommit: false,
    lostAfterCommit: false,
  };
  async function factTransaction<T>(
    callback: (tx: unknown) => Promise<T>,
  ): Promise<T> {
    const writes: (() => void)[] = [];
    const tx = {
      memoryFactFeedback: {
        create: async ({ data }: { data: Omit<FactRow, 'createdAt'> }) => {
          const row: FactRow = {
            organizationId: data.organizationId,
            userId: data.userId,
            searchId: data.searchId,
            factId: data.factId,
            rating: data.rating,
            comment: data.comment,
            createdAt: new Date('2026-12-11T10:00:00.000Z'),
          };
          writes.push(() => factRows.push(row));
          return {
            rating: row.rating,
            comment: row.comment,
            createdAt: row.createdAt,
          };
        },
      },
      $executeRaw: async (query: ReceiptSql) => {
        if (faults.failAnswerStore) return 0;
        const claimed = [...receipts.values()].some(
          (row) => row.id === query.values[2],
        );
        writes.push(() => receiptExecute(query));
        return claimed ? 1 : 0;
      },
    };
    const result = await callback(tx);
    if (faults.failCommit) throw new Error('commit failed');
    for (const write of writes) write();
    if (faults.lostAfterCommit) throw new Error('reply lost after commit');
    return result;
  }
  const realRecordFactFeedback = jest.requireActual<
    typeof import('@/lib/memory/feedback')
  >('@/lib/memory/feedback').recordFactFeedback;
  beforeAll(() => {
    mockedPrisma.$transaction = factTransaction;
    mockedPrisma.memorySearchLog = {
      findFirst: async () => ({ id: SEARCH }),
    };
    mockedPrisma.memoryFactFeedback = {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        factRows.find((row) =>
          Object.entries(where).every(
            ([field, value]) => row[field as keyof FactRow] === value,
          ),
        ) ?? null,
    };
  });
  beforeEach(() => {
    factRows = [];
    faults.failAnswerStore = false;
    faults.failCommit = false;
    faults.lostAfterCommit = false;
  });

  const USER_ID = 41;
  const FEEDBACK_ID = '2d0b9e3a-4f5c-4a7b-8c8d-9e0f1a2b3c4d';
  const ORG = '6f1c1b1e-0000-4000-8000-000000000007';
  const SEARCH = '6f1c1b1e-0000-4000-8000-000000000011';
  const FACT = '6f1c1b1e-0000-4000-8000-000000000012';
  const OTHER_FACT = '6f1c1b1e-0000-4000-8000-000000000013';
  const browser = webCoreTestSession(USER_ID);
  const desktopKey: WebCoreSession = {
    ...browser,
    auth: { kind: 'desktop-key', userApiKeyId: 9 },
  };
  const RATE = {
    clientUserMessageId: 'msg-1',
    clientChatId: 'chat-1',
    rating: 'down',
    provider: 'claude',
    projectId: 'project-1',
  };
  const SUBMIT = {
    kind: 'memory_fact',
    organizationExternalId: ORG,
    searchId: SEARCH,
    factId: FACT,
    rating: 'like',
    _meta: { idempotencyKey: '13131313-1313-4131-8131-131313131313' },
  };
  const CALLS: readonly [keyof typeof DEFINITIONS, Record<string, unknown>][] =
    [
      ['core.feedback.turn.rate', RATE],
      [
        'core.feedback.turn.update',
        {
          clientUserMessageId: 'msg-1',
          feedbackId: FEEDBACK_ID,
          reason: 'other',
        },
      ],
      [
        'core.feedback.turn.delete',
        { clientUserMessageId: 'msg-1', feedbackId: FEEDBACK_ID },
      ],
      ['core.feedback.turn.list', { clientChatId: 'chat-1' }],
      ['core.feedback.submit', SUBMIT],
    ];
  const SUMMARY = {
    feedbackId: FEEDBACK_ID,
    clientUserMessageId: 'msg-1',
    rating: 'down',
    hasComment: false,
    createdAt: '2026-12-11T10:00:00.000Z',
    updatedAt: '2026-12-11T10:00:00.000Z',
  };

  const DEFINITIONS = {
    ...CORE_FEEDBACK_INSTRUCTION_DEFINITIONS,
    ...CORE_FEEDBACK_QUERY_DEFINITIONS,
  };

  /**
   * A call through the production dispatcher (grants, `available`, params)
   * whose answer must parse as the operation's published result.
   */
  async function feedbackCall(
    method: keyof typeof DEFINITIONS,
    params: Record<string, unknown>,
    caller: WebCoreSession = browser,
  ) {
    return outcome(
      callWebCoreOperation(caller, method, params, DEFINITIONS[method].result),
    );
  }

  /** Waits for a condition the code under test reaches asynchronously. */
  async function waitFor(condition: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !condition(); i += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(condition()).toBe(true);
  }

  function servesEverything(): void {
    mockRecord.mockResolvedValue({ ok: true, value: SUMMARY });
    mockAttach.mockResolvedValue({ ok: true, value: SUMMARY });
    mockDelete.mockResolvedValue({ ok: true, value: { deleted: true } });
    mockStoredForMessage.mockResolvedValue({
      ok: true,
      value: { stored: false },
    });
    mockList.mockResolvedValue({ ok: true, value: [SUMMARY] });
    mockRequireMembership.mockResolvedValue({ orgId: 7, orgExternalId: ORG });
    mockSearchAllowed.mockResolvedValue(true);
    mockRateLimit.mockReturnValue({ limited: false });
    // Records, and settles the answer through the commit hook as the real
    // service does inside its insert's transaction.
    mockRecordFact.mockImplementation(
      async (
        _input: unknown,
        options?: {
          onCommit?: (
            tx: unknown,
            resource: unknown,
            result: unknown,
          ) => Promise<void>;
        },
      ) => {
        const result = {
          recorded: true,
          feedback: { rating: 'like', createdAt: '2026-12-11T10:00:00.000Z' },
        };
        const onCommit = options?.onCommit;
        if (onCommit !== undefined)
          await factTransaction((tx) =>
            onCommit(
              tx,
              { kind: 'memory_feedback', externalId: SEARCH },
              result,
            ),
          );
        return result;
      },
    );
  }

  function noServiceCalled(): void {
    for (const mock of [
      mockRecord,
      mockAttach,
      mockDelete,
      mockStoredForMessage,
      mockList,
      mockRequireMembership,
      mockRecordFact,
    ])
      expect(mock).not.toHaveBeenCalled();
  }

  beforeEach(() => {
    jest.clearAllMocks();
    servesEverything();
  });

  describe('who reaches core.feedback.*', () => {
    it('serves all five operations to a signed-in browser session and desktop key', async () => {
      for (const caller of [browser, desktopKey]) {
        const operations = webCoreManifestOperations(
          webCoreGrants(caller.principalId, caller.auth),
          await webCoreUnavailableOperations(caller),
          false,
        ).map(({ name }) => name);
        expect(operations).toEqual(
          expect.arrayContaining(CALLS.map(([method]) => method)),
        );
        for (const [method, params] of CALLS)
          expect(await feedbackCall(method, params, caller)).toMatchObject({
            ok: true,
          });
      }
    });

    it('refuses an agent session the grant, a guest the operation and a caller without a principal the grant, before any service runs', async () => {
      const agents: WebCoreSession[] = [
        { ...browser, auth: { kind: 'agent-chat', chatId: 'chat-1' } },
        {
          ...browser,
          auth: { kind: 'agent-connection', agentConnectionId: 3 },
        },
        { ...browser, auth: { kind: 'cloud-run', executionId: 'run-1' } },
      ];
      const guest: WebCoreSession = {
        ...browser,
        user: { ...browser.user, isAnonymous: true },
      };
      const signedOut: WebCoreSession = { ...browser, principalId: '' };
      for (const [method, params] of CALLS) {
        for (const agent of agents)
          expect(await feedbackCall(method, params, agent)).toMatchObject({
            ok: false,
            error: { kind: 'permission_denied' },
          });
        expect(await feedbackCall(method, params, guest)).toMatchObject({
          ok: false,
          error: { kind: 'capability_unavailable' },
        });
        expect(await feedbackCall(method, params, signedOut)).toMatchObject({
          ok: false,
          error: { kind: 'permission_denied' },
        });
      }
      noServiceCalled();
    });
  });

  describe('turn feedback', () => {
    it('records a rating as the caller, with no organization, and drops a conflicting or malformed one as desktop does', async () => {
      expect(await feedbackCall('core.feedback.turn.rate', RATE)).toEqual({
        ok: true,
        result: { recorded: true, queued: false, feedbackId: FEEDBACK_ID },
      });
      expect(mockRecord).toHaveBeenCalledWith({
        userId: USER_ID,
        request: {
          clientUserMessageId: 'msg-1',
          clientChatId: 'chat-1',
          rating: 'down',
          provider: 'claude',
        },
      });
      // A chat id blank after trimming drops before the service runs.
      mockRecord.mockClear();
      expect(
        await feedbackCall('core.feedback.turn.rate', {
          ...RATE,
          clientChatId: '   ',
        }),
      ).toEqual({ ok: true, result: { recorded: false, queued: false } });
      expect(mockRecord).not.toHaveBeenCalled();
      mockRecord.mockResolvedValue({ ok: false, status: 409, error: 'x' });
      expect(await feedbackCall('core.feedback.turn.rate', RATE)).toEqual({
        ok: true,
        result: { recorded: false, queued: false },
      });
      mockRecord.mockResolvedValue({
        ok: false,
        status: 500,
        error: 'db down',
      });
      expect(await feedbackCall('core.feedback.turn.rate', RATE)).toMatchObject(
        {
          ok: false,
          error: {
            kind: 'unavailable',
            message: 'Feedback is unavailable right now.',
          },
        },
      );
    });

    it('amends only a recorded rating, and queues nothing', async () => {
      const update = {
        clientUserMessageId: ' msg-1 ',
        feedbackId: FEEDBACK_ID,
        reason: 'other',
        comment: '  why  ',
      };
      expect(await feedbackCall('core.feedback.turn.update', update)).toEqual({
        ok: true,
        result: { recorded: true, queued: false },
      });
      expect(mockAttach).toHaveBeenCalledWith({
        userId: USER_ID,
        feedbackId: FEEDBACK_ID,
        clientUserMessageId: 'msg-1',
        reason: 'other',
        comment: 'why',
      });
      mockAttach.mockClear();
      expect(
        await feedbackCall('core.feedback.turn.update', {
          clientUserMessageId: 'msg-1',
          comment: 'why',
        }),
      ).toEqual({ ok: true, result: { recorded: false, queued: false } });
      expect(mockAttach).not.toHaveBeenCalled();
      mockAttach.mockResolvedValue({ ok: false, status: 404, error: 'x' });
      expect(await feedbackCall('core.feedback.turn.update', update)).toEqual({
        ok: true,
        result: { recorded: false, queued: false },
      });
    });

    it('clears by the hosted id; without one deletes nothing and answers cleared only when the caller has no rating for the trimmed turn; refuses a service failure', async () => {
      // No hosted id: a stored rating stays and the answer says so.
      mockStoredForMessage.mockResolvedValue({
        ok: true,
        value: { stored: true },
      });
      expect(
        await feedbackCall('core.feedback.turn.delete', {
          clientUserMessageId: ' msg-1 ',
        }),
      ).toEqual({ ok: true, result: { cleared: false } });
      expect(mockStoredForMessage).toHaveBeenCalledWith({
        userId: USER_ID,
        clientUserMessageId: 'msg-1',
      });
      mockStoredForMessage.mockResolvedValue({
        ok: true,
        value: { stored: false },
      });
      expect(
        await feedbackCall('core.feedback.turn.delete', {
          clientUserMessageId: 'msg-1',
        }),
      ).toEqual({ ok: true, result: { cleared: true } });
      expect(mockDelete).not.toHaveBeenCalled();
      mockStoredForMessage.mockResolvedValue({
        ok: false,
        status: 500,
        error: 'x',
      });
      expect(
        await feedbackCall('core.feedback.turn.delete', {
          clientUserMessageId: 'msg-1',
        }),
      ).toMatchObject({ ok: false, error: { kind: 'unavailable' } });

      mockStoredForMessage.mockClear();
      const remove = { clientUserMessageId: 'msg-1', feedbackId: FEEDBACK_ID };
      expect(await feedbackCall('core.feedback.turn.delete', remove)).toEqual({
        ok: true,
        result: { cleared: true },
      });
      expect(mockDelete).toHaveBeenCalledWith({
        userId: USER_ID,
        feedbackId: FEEDBACK_ID,
        clientUserMessageId: 'msg-1',
      });
      expect(mockStoredForMessage).not.toHaveBeenCalled();
      // The hosted id rates another of the caller's turns: nothing cleared.
      mockDelete.mockResolvedValueOnce({ ok: false, status: 409, error: 'x' });
      expect(await feedbackCall('core.feedback.turn.delete', remove)).toEqual({
        ok: true,
        result: { cleared: false },
      });
      // A stale hosted id: cleared only when the turn holds no newer rating.
      mockDelete.mockResolvedValue({ ok: false, status: 404, error: 'x' });
      mockStoredForMessage.mockResolvedValue({
        ok: true,
        value: { stored: false },
      });
      expect(
        await feedbackCall('core.feedback.turn.delete', {
          ...remove,
          clientUserMessageId: ' msg-1 ',
        }),
      ).toEqual({ ok: true, result: { cleared: true } });
      expect(mockStoredForMessage).toHaveBeenCalledWith({
        userId: USER_ID,
        clientUserMessageId: 'msg-1',
      });
      mockStoredForMessage.mockResolvedValue({
        ok: true,
        value: { stored: true },
      });
      expect(await feedbackCall('core.feedback.turn.delete', remove)).toEqual({
        ok: true,
        result: { cleared: false },
      });
      mockDelete.mockResolvedValue({ ok: false, status: 500, error: 'x' });
      expect(
        await feedbackCall('core.feedback.turn.delete', remove),
      ).toMatchObject({
        ok: false,
        error: { kind: 'unavailable' },
      });
    });

    it('without a hosted id deletes nothing, in this chat or another, and answers cleared only when the caller has no rating for the turn, through the real service query', async () => {
      const { turnFeedbackStoredForMessage } = jest.requireActual<
        typeof import('@/lib/feedback/turn-feedback-service')
      >('@/lib/feedback/turn-feedback-service');
      mockStoredForMessage.mockImplementation(turnFeedbackStoredForMessage);
      const seeded = [
        // The caller's rating of msg-1, stored under another chat.
        {
          userId: USER_ID,
          clientUserMessageId: 'msg-1',
          clientChatId: 'chat-2',
        },
        {
          userId: USER_ID,
          clientUserMessageId: 'msg-2',
          clientChatId: 'chat-1',
        },
        { userId: 42, clientUserMessageId: 'msg-3', clientChatId: 'chat-1' },
      ];
      storedRows = seeded.map((row) => ({ ...row }));
      const clear = (clientUserMessageId: string) =>
        feedbackCall('core.feedback.turn.delete', { clientUserMessageId });
      // Another chat's rating of the turn: kept, and not reported cleared.
      expect(await clear('msg-1')).toEqual({
        ok: true,
        result: { cleared: false },
      });
      // The caller's own rating: kept, and not reported cleared.
      expect(await clear('msg-2')).toEqual({
        ok: true,
        result: { cleared: false },
      });
      // No rating of the caller's for the turn, only another user's: cleared.
      expect(await clear('msg-3')).toEqual({
        ok: true,
        result: { cleared: true },
      });
      expect(storedRows).toEqual(seeded);
    });

    it('acts by hosted id only on the turn the request names, through the real service queries', async () => {
      const service = jest.requireActual<
        typeof import('@/lib/feedback/turn-feedback-service')
      >('@/lib/feedback/turn-feedback-service');
      mockDelete.mockImplementation(service.deleteTurnFeedback);
      mockAttach.mockImplementation(service.attachTurnFeedbackDetail);
      mockStoredForMessage.mockImplementation(
        service.turnFeedbackStoredForMessage,
      );
      const OTHER_ID = '3e1c0f4b-5a6d-4b8c-9d0e-1f2a3b4c5d6e';
      const msg1 = {
        id: 1,
        externalId: FEEDBACK_ID,
        userId: USER_ID,
        clientUserMessageId: 'msg-1',
        rating: 'DOWN',
      };
      const msg2 = {
        ...msg1,
        id: 2,
        externalId: OTHER_ID,
        clientUserMessageId: 'msg-2',
      };
      storedRows = [{ ...msg1 }, { ...msg2 }];
      // msg-1's hosted id sent for msg-2: neither rating changes.
      expect(
        await feedbackCall('core.feedback.turn.update', {
          clientUserMessageId: 'msg-2',
          feedbackId: FEEDBACK_ID,
          reason: 'other',
        }),
      ).toEqual({ ok: true, result: { recorded: false, queued: false } });
      expect(
        await feedbackCall('core.feedback.turn.delete', {
          clientUserMessageId: 'msg-2',
          feedbackId: FEEDBACK_ID,
        }),
      ).toEqual({ ok: true, result: { cleared: false } });
      expect(storedRows).toEqual([msg1, msg2]);
      // The pair that matches (trimmed, as rate stored it) clears that turn only.
      expect(
        await feedbackCall('core.feedback.turn.delete', {
          clientUserMessageId: ' msg-1 ',
          feedbackId: FEEDBACK_ID,
        }),
      ).toEqual({ ok: true, result: { cleared: true } });
      expect(storedRows).toEqual([msg2]);
      // A stale hosted id for msg-2, which holds a newer rating: an update
      // records nothing and says so, and a delete keeps it.
      const stale = {
        clientUserMessageId: 'msg-2',
        feedbackId: '7d0c2a1e-9b3f-4e5a-8c6d-2f1e0a9b8c7d',
      };
      expect(
        await feedbackCall('core.feedback.turn.update', {
          ...stale,
          reason: 'other',
        }),
      ).toEqual({ ok: true, result: { recorded: false, queued: false } });
      expect(await feedbackCall('core.feedback.turn.delete', stale)).toEqual({
        ok: true,
        result: { cleared: false },
      });
      expect(storedRows).toEqual([msg2]);
      // A hosted id alone (the REST routes) deletes as before, with no turn check.
      expect(
        await service.deleteTurnFeedback({
          userId: USER_ID,
          feedbackId: OTHER_ID,
        }),
      ).toEqual({ ok: true, value: { deleted: true } });
      expect(storedRows).toEqual([]);
    });

    it("lists the caller's own rows for the chat, the newest 10,000 at most", async () => {
      const rows = Array.from({ length: 10_001 }, (_, n) => ({
        ...SUMMARY,
        clientUserMessageId: `msg-${n}`,
      }));
      mockList.mockResolvedValue({ ok: true, value: rows });
      const listed = await feedbackCall('core.feedback.turn.list', {
        clientChatId: 'chat-1',
      });
      expect(mockList).toHaveBeenCalledWith({
        userId: USER_ID,
        clientChatId: 'chat-1',
      });
      expect(listed).toMatchObject({ ok: true });
      if (!listed.ok) return;
      const { feedback } = listed.result as { feedback: typeof rows };
      expect(feedback).toHaveLength(10_000);
      expect(feedback[0]?.clientUserMessageId).toBe('msg-1');

      // Rate stores the chat id trimmed and drops a blank one; list matches it.
      mockList.mockClear();
      await feedbackCall('core.feedback.turn.list', {
        clientChatId: ' chat-1 ',
      });
      expect(mockList).toHaveBeenCalledWith({
        userId: USER_ID,
        clientChatId: 'chat-1',
      });
      mockList.mockClear();
      expect(
        await feedbackCall('core.feedback.turn.list', { clientChatId: '   ' }),
      ).toEqual({ ok: true, result: { feedback: [] } });
      expect(mockList).not.toHaveBeenCalled();
    });
  });

  describe('memory feedback', () => {
    /** The MCP tool's answer for the same person and fact. */
    function viaMcp() {
      return recordConnectionFactFeedback(
        { user: { id: USER_ID, externalId: `u-${USER_ID}` } },
        {
          organizationExternalId: ORG,
          searchId: SEARCH,
          factId: FACT,
          rating: 'like',
        },
      );
    }

    it('keeps the MCP gates: membership, memory search and the rate limit, row for row', async () => {
      const cases: [string, () => void][] = [
        [
          'not a member',
          () =>
            mockRequireMembership.mockRejectedValue(
              new MembershipError(404, 'Not found'),
            ),
        ],
        ['memory search off', () => mockSearchAllowed.mockResolvedValue(false)],
        [
          'rate limited',
          () =>
            mockRateLimit.mockReturnValue({
              limited: true,
              retryAfterSeconds: 30,
            }),
        ],
        ['recorded', () => undefined],
      ];
      const rows: unknown[] = [];
      for (const [name, arrange] of cases) {
        servesEverything();
        arrange();
        const mcp = await viaMcp();
        servesEverything();
        arrange();
        // Its own key per case: a recorded-false answer replays for its key.
        const web = await feedbackCall('core.feedback.submit', {
          ...SUBMIT,
          _meta: { idempotencyKey: `gates-${name}` },
        });
        rows.push({
          name,
          mcp: mcp.ok ? mcp.output : { refused: mcp.error.code },
          web: web.ok
            ? web.result
            : { refused: web.error.kind, retry: web.error.retry },
        });
      }
      expect(rows).toEqual([
        {
          name: 'not a member',
          mcp: { recorded: false },
          web: { recorded: false },
        },
        {
          name: 'memory search off',
          mcp: { recorded: false },
          web: { recorded: false },
        },
        {
          name: 'rate limited',
          mcp: { refused: 'rate_limited' },
          web: {
            refused: 'resource_exhausted',
            retry: { kind: 'same_idempotency_key', delayMs: 30_000 },
          },
        },
        {
          name: 'recorded',
          mcp: {
            recorded: true,
            feedback: { rating: 'like', createdAt: '2026-12-11T10:00:00.000Z' },
          },
          web: {
            recorded: true,
            feedback: { rating: 'like', createdAt: '2026-12-11T10:00:00.000Z' },
          },
        },
      ]);
      expect(mockRecordFact).toHaveBeenLastCalledWith(
        {
          organizationId: 7,
          userId: USER_ID,
          searchId: SEARCH,
          factId: FACT,
          rating: 'like',
          comment: undefined,
        },
        { onCommit: expect.any(Function) },
      );
    });

    it('replays a same-key, same-params retry without recording again, and requires the key', async () => {
      const first = await feedbackCall('core.feedback.submit', SUBMIT);
      expect(first).toEqual({
        ok: true,
        result: {
          recorded: true,
          feedback: { rating: 'like', createdAt: '2026-12-11T10:00:00.000Z' },
        },
      });
      expect(await feedbackCall('core.feedback.submit', SUBMIT)).toEqual(first);
      expect(mockRecordFact).toHaveBeenCalledTimes(1);
      const withoutKey: Record<string, unknown> = { ...SUBMIT };
      delete withoutKey._meta;
      expect(
        await feedbackCall('core.feedback.submit', withoutKey),
      ).toMatchObject({
        ok: false,
        error: { kind: 'invalid_argument' },
      });
      expect(mockRecordFact).toHaveBeenCalledTimes(1);
    });

    it("refuses a same key with another fact before any write, with the helper's key-reuse refusal", async () => {
      await feedbackCall('core.feedback.submit', SUBMIT);
      expect(
        await feedbackCall('core.feedback.submit', {
          ...SUBMIT,
          factId: OTHER_FACT,
        }),
      ).toMatchObject({
        ok: false,
        error: {
          kind: 'invalid_argument',
          message: WEB_CORE_KEY_REUSED_MESSAGE,
        },
      });
      expect(mockRecordFact).toHaveBeenCalledTimes(1);
    });

    it('records another fact under a different key', async () => {
      await feedbackCall('core.feedback.submit', SUBMIT);
      expect(
        await feedbackCall('core.feedback.submit', {
          ...SUBMIT,
          factId: OTHER_FACT,
          _meta: { idempotencyKey: '14141414-1414-4141-8141-141414141414' },
        }),
      ).toMatchObject({ ok: true, result: { recorded: true } });
      expect(mockRecordFact).toHaveBeenCalledTimes(2);
      expect(mockRecordFact).toHaveBeenLastCalledWith(
        expect.objectContaining({ factId: OTHER_FACT }),
        { onCommit: expect.any(Function) },
      );
    });

    it('replays no stored answer once the caller has lost access, and asks the writer nothing', async () => {
      expect(await feedbackCall('core.feedback.submit', SUBMIT)).toMatchObject({
        ok: true,
        result: { recorded: true },
      });
      mockSearchAllowed.mockResolvedValue(false);
      expect(await feedbackCall('core.feedback.submit', SUBMIT)).toEqual({
        ok: true,
        result: { recorded: false },
      });
      servesEverything();
      mockRequireMembership.mockRejectedValue(
        new MembershipError(404, 'Not found'),
      );
      expect(await feedbackCall('core.feedback.submit', SUBMIT)).toEqual({
        ok: true,
        result: { recorded: false },
      });
      expect(mockRecordFact).toHaveBeenCalledTimes(1);
      // Access back: the stored answer replays, with no second write.
      servesEverything();
      expect(await feedbackCall('core.feedback.submit', SUBMIT)).toMatchObject({
        ok: true,
        result: { recorded: true },
      });
      expect(mockRecordFact).toHaveBeenCalledTimes(1);
    });

    it('stores no answer for an ineligible caller, whatever key it sends, so the records cannot grow', async () => {
      const ineligible: [string, () => void][] = [
        [
          'not-a-member',
          () =>
            mockRequireMembership.mockRejectedValue(
              new MembershipError(404, 'Not found'),
            ),
        ],
        ['search-off', () => mockSearchAllowed.mockResolvedValue(false)],
      ];
      for (const [name, arrange] of ineligible) {
        servesEverything();
        arrange();
        for (const n of [1, 2, 3])
          expect(
            await feedbackCall('core.feedback.submit', {
              ...SUBMIT,
              _meta: { idempotencyKey: `${name}-${n}` },
            }),
          ).toEqual({ ok: true, result: { recorded: false } });
      }
      expect(receipts.size).toBe(0);
      expect(claimInserts).toBe(0);
      expect(mockRecordFact).not.toHaveBeenCalled();
    });

    it('stores no answer when the writer records nothing, so the same key asks the writer again', async () => {
      // Access passes; the writer finds no occurrence and settles no commit.
      mockRecordFact.mockResolvedValue({ recorded: false });
      for (let call = 0; call < 2; call += 1)
        expect(await feedbackCall('core.feedback.submit', SUBMIT)).toEqual({
          ok: true,
          result: { recorded: false },
        });
      expect(receipts.size).toBe(0);
      expect(mockRecordFact).toHaveBeenCalledTimes(2);
    });

    it('replays no answer it waited on once the caller has lost access meanwhile', async () => {
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const settles = mockRecordFact.getMockImplementation();
      mockRecordFact.mockImplementation(async (...args: unknown[]) => {
        await held;
        return settles?.(...args);
      });
      const first = feedbackCall('core.feedback.submit', SUBMIT);
      await waitFor(() => mockRecordFact.mock.calls.length === 1);
      // The second call passes the access check, then waits on the first's claim.
      const second = feedbackCall('core.feedback.submit', SUBMIT);
      await waitFor(() => claimInserts === 2);
      mockSearchAllowed.mockResolvedValue(false);
      release();
      expect(await first).toMatchObject({
        ok: true,
        result: { recorded: true },
      });
      expect(await second).toEqual({ ok: true, result: { recorded: false } });
      expect(mockRecordFact).toHaveBeenCalledTimes(1);
    });

    it('writes nothing once the deadline has passed by the time the key is claimed, and the key runs again', async () => {
      const deadlineAt = new Date(Date.now() + 60_000);
      const now = jest.spyOn(Date, 'now');
      try {
        // Admitted in time; the deadline passes during the access check.
        mockSearchAllowed.mockImplementation(async () => {
          now.mockReturnValue(deadlineAt.getTime() + 1);
          return true;
        });
        expect(
          await feedbackCall('core.feedback.submit', {
            ...SUBMIT,
            _meta: { ...SUBMIT._meta, deadlineAt: deadlineAt.toISOString() },
          }),
        ).toMatchObject({
          ok: false,
          error: {
            kind: 'deadline_exceeded',
            retry: { kind: 'same_idempotency_key' },
          },
        });
      } finally {
        now.mockRestore();
      }
      expect(mockRecordFact).not.toHaveBeenCalled();
      expect(receipts.size).toBe(0);
    });

    it('rolls the feedback insert back when its answer cannot be stored, through the real service', async () => {
      mockRecordFact.mockImplementation(realRecordFactFeedback);
      faults.failAnswerStore = true;
      expect(await feedbackCall('core.feedback.submit', SUBMIT)).toMatchObject({
        ok: false,
        error: { kind: 'unavailable' },
      });
      expect(factRows).toEqual([]);
      expect(receipts.size).toBe(0);
      // Nothing committed, so the same key runs again.
      faults.failAnswerStore = false;
      expect(await feedbackCall('core.feedback.submit', SUBMIT)).toMatchObject({
        ok: true,
        result: { recorded: true },
      });
      expect(factRows).toHaveLength(1);
    });

    it('commits the feedback and its stored answer together, through the real service', async () => {
      mockRecordFact.mockImplementation(realRecordFactFeedback);
      faults.failCommit = true;
      // An untyped storage error leaves the in-process dispatcher as thrown.
      await expect(
        feedbackCall('core.feedback.submit', SUBMIT),
      ).rejects.toThrow('commit failed');
      expect(factRows).toEqual([]);
      expect(receipts.size).toBe(0);
    });

    it('keeps the stored answer when the reply is lost after the commit, so a retry replays it and records once', async () => {
      mockRecordFact.mockImplementation(realRecordFactFeedback);
      faults.lostAfterCommit = true;
      await expect(
        feedbackCall('core.feedback.submit', SUBMIT),
      ).rejects.toThrow('reply lost after commit');
      faults.lostAfterCommit = false;
      expect(await feedbackCall('core.feedback.submit', SUBMIT)).toEqual({
        ok: true,
        result: {
          recorded: true,
          feedback: { rating: 'like', createdAt: '2026-12-11T10:00:00.000Z' },
        },
      });
      expect(factRows).toHaveLength(1);
    });
  });
});
