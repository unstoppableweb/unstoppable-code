/**
 * core.sharing.chats.* on the web core (CAN-6046): the shared-with-me and
 * shared-by-me cloud chat lists answer from the REST shared-container
 * services, so the rows, eligibility and capabilities match REST.
 */
import {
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
const mockClaim = jest.fn<Promise<number>, [number]>();
const mockSharingEnabled = jest.fn<Promise<boolean>, [number]>();
const mockOwnersWithTasks = jest.fn<Promise<ReadonlySet<number>>, [number[]]>();
const mockRequireMembership = jest.fn();
const mockGrantFindMany = jest.fn();
const mockContainerFindMany = jest.fn();
const mockCloudChatFindMany = jest.fn();
const mockOrganizationUserFindMany = jest.fn();
const mockOrganizationConfig = jest.fn();

jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/shared-containers/pending-invite-service', () => ({
  claimPendingSharedContainerInvites: (userId: number) => mockClaim(userId),
}));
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

// Imported after the mocks.
// eslint-disable-next-line import/first
import { TeamServiceError } from '@/lib/teams/team-service';
// eslint-disable-next-line import/first
import { listSharedWithMe } from '@/lib/shared-containers/container-service';
// eslint-disable-next-line import/first
import { callWebCoreOperation } from '@/lib/web-core/in-process';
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
  mockClaim.mockResolvedValue(0);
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

  it('is a pure read: it claims no pending invite and writes no Personal organization', async () => {
    mockGrantFindMany.mockResolvedValue([grant(1)]);
    expect((await outcome(call(WITH_ME))).ok).toBe(true);
    expect(mockClaim).not.toHaveBeenCalled();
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
  it('keeps the REST list unchanged: it claims, then lists worktree and cloud chat shares', async () => {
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
    expect(mockClaim).toHaveBeenCalledWith(CALLER_ID);
    expect(grantQuery().where.container.OR[0]).toEqual({
      containerType: { not: 'CLOUD_CHAT' },
    });
  });
});
