/**
 * Shared connections for project teams (CAN-6243, CAN-6247, CAN-6248). An
 * organization's connection reaches a chat only with a claim the web core
 * signed, and the proxy re-checks the claim's person, key, project grant,
 * the project's bindings and its tool limits on every call. The test issues
 * claims through the web core handler and decides calls as the proxy does,
 * over the Prisma store and a fake database. A break here lets a person
 * reach another project's tools, keeps a removed person or connection
 * working, or lets a project ignore its tool limit.
 *
 * Every use is recorded with the person, project and chat from the claim
 * (CAN-6249), never with its arguments, and kept 180 days. A break here
 * loses the answer to "who did that?".
 *
 * Shared connections end cleanly (CAN-6253): a scheduled run of someone no
 * longer on the project is refused by name and the project's admins are
 * told, and a connection that needs a new sign-in is emailed to them once
 * per expiry. A break here keeps a departed person's runs failing silently
 * or floods admins with the same notice.
 */
jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/auth', () => ({}));
/** Connections whose tools a scheduled claim had listed (CAN-6252). */
const toolListings: string[] = [];
jest.mock('@/lib/mcp-connections/tool-listing', () => ({
  // Listing stores the server's read-only hints on the connection.
  listOrganizationUpstreamTools: async (
    _user: unknown,
    _organizationId: number,
    id: string,
  ) => {
    toolListings.push(id);
    const row = data.connections.find(
      (connection) => connection.externalId === id,
    );
    if (row) {
      row.readOnlyTools = ['read_channel'];
      row.readOnlyToolsAt = new Date();
    }
    return [];
  },
}));

/** Notices the shared connections service queued for admins (CAN-6253). */
const queuedNotices: { notice: unknown; since: Date | undefined }[] = [];
jest.mock('@/lib/shared-connections/admin-notices', () => {
  const actual = jest.requireActual<
    typeof import('@/lib/shared-connections/admin-notices')
  >('@/lib/shared-connections/admin-notices');
  return {
    ...actual,
    queueSharedConnectionAdminNotice: async (
      ...args: Parameters<typeof actual.queueSharedConnectionAdminNotice>
    ) => {
      const [notice, , options] = args;
      if (options?.db !== undefined)
        return actual.queueSharedConnectionAdminNotice(...args);
      queuedNotices.push({ notice, since: options?.since });
    },
  };
});

process.env.BETTER_AUTH_SECRET = 'shared-connections-test-secret';

import {
  CORE_INTEGRATION_SHARED_CONNECTION_INSTRUCTION_DEFINITIONS,
  SharedConnectionSessionIssueResultSchema,
  type StoredProjectCapabilitySetup,
} from '@canopy/protocol/canopy-core';
import { McpToolGate } from '@/lib/mcp-connections/tool-gate';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  setSharedConnectionStoreForTests,
  WEB_CORE_SHARED_CONNECTION_HANDLERS,
} from '@/lib/web-core/shared-connections';
import { webCoreGrants } from '@/lib/web-core/manifest';
import type { Prisma } from '../../../../generated/client';
import { createPrismaSharedConnectionStore } from '../prisma-store';
import type { RootPrismaClient } from '@/lib/prisma';
import {
  queueSharedConnectionExpiryNotices,
  sharedConnectionNoticeEmail,
} from '../admin-notices';
import { authorizeSharedConnectionCall } from '../service';
import {
  jsonRpcCall,
  pruneExpiredSharedConnectionUsage,
  recordSharedConnectionUse,
} from '../usage';

const ACME_ORG = { id: 1, externalId: '00000000-0000-4000-8000-0000000000a1' };
const OTHER_ORG = { id: 2, externalId: '00000000-0000-4000-8000-0000000000a2' };
const ACME_WEB = '00000000-0000-4000-8000-0000000000b1';
const ACME_MOBILE = '00000000-0000-4000-8000-0000000000b2';
const OTHER_ORG_PROJECT = '00000000-0000-4000-8000-0000000000b3';
const ACME_PRIVATE = '00000000-0000-4000-8000-0000000000b4';
const NOTION = '00000000-0000-4000-8000-0000000000c1';
const LINEAR = '00000000-0000-4000-8000-0000000000c2';
const OTHER_ORG_GITHUB = '00000000-0000-4000-8000-0000000000c3';

/** On both Acme projects through direct grants. */
const ALICE = 10;
/** An Acme member who can see the projects but was never added. */
const BOB = 11;
/** On Acme web only through the organization-wide "everyone" grant. */
const CAROL = 12;
/** On Acme web through a team. */
const DAN = 13;
const ALICE_KEY = 100;
const BOB_KEY = 101;
const DAN_KEY = 103;

interface Project {
  id: number;
  externalId: string;
  name: string;
  state: 'ACTIVE' | 'ARCHIVED' | 'DELETED';
  visibility: 'ORGANIZATION' | 'PRIVATE';
  ownerOrganizationId: number;
  capabilitySetup: StoredProjectCapabilitySetup | null;
}

interface Connection {
  id: number;
  externalId: string;
  ownerOrganizationId: number;
  serverKey: string;
  configId: string;
  displayName: string;
  label: string | null;
  identityKind: 'USER' | 'BOT';
  status: 'CONNECTED';
  routeId: string;
  enabled: boolean;
  enabledTools: string[] | null;
  readOnlyTools?: string[] | null;
  readOnlyToolsAt?: Date | null;
}

const setupWith = (
  connectors: StoredProjectCapabilitySetup['connectors'],
): StoredProjectCapabilitySetup => ({
  version: 1,
  added: [],
  removed: [],
  dismissedRecommendations: [],
  connectors,
});

function seed() {
  return {
    organizations: [ACME_ORG, OTHER_ORG],
    members: [
      { organizationId: ACME_ORG.id, userId: ALICE },
      { organizationId: ACME_ORG.id, userId: BOB },
      { organizationId: ACME_ORG.id, userId: CAROL },
      { organizationId: ACME_ORG.id, userId: DAN },
    ],
    projects: [
      {
        id: 1,
        externalId: ACME_WEB,
        name: 'Acme web',
        state: 'ACTIVE',
        visibility: 'ORGANIZATION',
        ownerOrganizationId: ACME_ORG.id,
        // Notion comes from the organization's defaults, read only here.
        capabilitySetup: setupWith({
          added: [],
          removed: [],
          limits: { [NOTION]: ['read_channel'] },
        }),
      },
      {
        id: 2,
        externalId: ACME_MOBILE,
        name: 'Acme mobile',
        state: 'ACTIVE',
        visibility: 'ORGANIZATION',
        ownerOrganizationId: ACME_ORG.id,
        // Linear is added here only; Notion is switched off here.
        capabilitySetup: setupWith({
          added: [{ kind: 'connector', id: LINEAR }],
          removed: [{ kind: 'connector', id: NOTION }],
          limits: {},
        }),
      },
      {
        id: 3,
        externalId: OTHER_ORG_PROJECT,
        name: 'Globex',
        state: 'ACTIVE',
        visibility: 'ORGANIZATION',
        ownerOrganizationId: OTHER_ORG.id,
        capabilitySetup: setupWith({
          added: [{ kind: 'connector', id: OTHER_ORG_GITHUB }],
          removed: [],
          limits: {},
        }),
      },
      {
        id: 4,
        externalId: ACME_PRIVATE,
        name: 'Acme secret',
        state: 'ACTIVE',
        visibility: 'PRIVATE',
        ownerOrganizationId: ACME_ORG.id,
        capabilitySetup: null,
      },
    ] as Project[],
    defaults: new Map<number, unknown>([
      [ACME_ORG.id, [{ kind: 'connector', id: NOTION }]],
    ]),
    userGrants: [
      { trackedWorkspaceId: 1, userId: ALICE },
      { trackedWorkspaceId: 2, userId: ALICE },
    ],
    teamGrants: [{ trackedWorkspaceId: 1, teamMembers: [DAN] }],
    // CAROL is on Acme web only through the "everyone" grant: it makes the
    // project visible to her, and never lets her use its connections.
    everyoneGrants: [{ trackedWorkspaceId: 1 }],
    instances: [
      { trackedWorkspaceId: 1, actorUserId: ALICE, state: 'READY' },
      { trackedWorkspaceId: 2, actorUserId: ALICE, state: 'READY' },
      { trackedWorkspaceId: 1, actorUserId: BOB, state: 'READY' },
      { trackedWorkspaceId: 1, actorUserId: CAROL, state: 'READY' },
      { trackedWorkspaceId: 1, actorUserId: DAN, state: 'READY' },
    ],
    chatClaims: [] as {
      userId: number;
      chatId: string;
      trackedWorkspaceId: number;
      createdAt: Date;
    }[],
    users: new Map<number, string>([
      [ALICE, 'Alice Example'],
      [BOB, 'Bob Example'],
    ]),
    connections: [
      {
        id: 1,
        externalId: NOTION,
        ownerOrganizationId: ACME_ORG.id,
        serverKey: 'notion',
        configId: 'default',
        displayName: 'Notion',
        label: 'Acme Notion',
        identityKind: 'USER',
        status: 'CONNECTED',
        routeId: 'route-notion',
        enabled: true,
        enabledTools: ['read_channel', 'post_message'],
        // Never listed: until it is, every tool counts as a write.
        readOnlyTools: null,
        readOnlyToolsAt: null,
      },
      {
        id: 2,
        externalId: LINEAR,
        ownerOrganizationId: ACME_ORG.id,
        serverKey: 'linear',
        configId: 'default',
        displayName: 'Linear',
        label: null,
        identityKind: 'USER',
        status: 'CONNECTED',
        routeId: 'route-linear',
        enabled: true,
        enabledTools: null,
        // Read from Linear an hour ago (CAN-6252).
        readOnlyTools: ['list_issues'],
        readOnlyToolsAt: new Date(Date.now() - 60 * 60_000),
      },
      {
        id: 3,
        externalId: OTHER_ORG_GITHUB,
        ownerOrganizationId: OTHER_ORG.id,
        serverKey: 'github',
        configId: 'default',
        displayName: 'GitHub',
        label: null,
        identityKind: 'USER',
        status: 'CONNECTED',
        routeId: 'route-github',
        enabled: true,
        enabledTools: null,
        readOnlyTools: null,
        readOnlyToolsAt: null,
      },
    ] as Connection[],
  };
}

let data = seed();

/** The few Prisma calls the store makes, over `data`. */
function fakeDb(): Prisma.TransactionClient {
  const project = (where: { externalId?: string; id?: number }) =>
    data.projects.find((row) =>
      where.externalId !== undefined
        ? row.externalId === where.externalId
        : row.id === where.id,
    );
  const db = {
    trackedWorkspace: {
      findUnique: async ({
        where,
      }: {
        where: { externalId?: string; id?: number };
      }) => {
        const row = project(where);
        if (!row) return null;
        const organization = data.organizations.find(
          (org) => org.id === row.ownerOrganizationId,
        );
        return {
          ...row,
          ownerType: 'ORGANIZATION',
          ownerOrganization: organization
            ? { ...organization, deletedAt: null }
            : null,
          capabilitySetupRevision: 1,
        };
      },
    },
    organizationUser: {
      findUnique: async ({
        where,
      }: {
        where: {
          organizationId_userId: { organizationId: number; userId: number };
        };
      }) =>
        data.members.find(
          (member) =>
            member.organizationId ===
              where.organizationId_userId.organizationId &&
            member.userId === where.organizationId_userId.userId,
        ) ?? null,
      findMany: async ({ where }: { where: { userId: number } }) =>
        data.members
          .filter((member) => member.userId === where.userId)
          .map((member) => ({
            organizationId: member.organizationId,
            createdAt: new Date(0),
          })),
    },
    trackedWorkspaceUserGrant: {
      count: async ({
        where,
      }: {
        where: { trackedWorkspaceId: number; userId: number };
      }) =>
        data.userGrants.filter(
          (grant) =>
            grant.trackedWorkspaceId === where.trackedWorkspaceId &&
            grant.userId === where.userId,
        ).length,
    },
    trackedWorkspaceTeamGrant: {
      count: async ({
        where,
      }: {
        where: {
          trackedWorkspaceId: number;
          team: { users: { some: { userId: number } } };
        };
      }) =>
        data.teamGrants.filter(
          (grant) =>
            grant.trackedWorkspaceId === where.trackedWorkspaceId &&
            grant.teamMembers.includes(where.team.users.some.userId),
        ).length,
    },
    trackedWorkspaceOrganizationGrant: {
      count: async ({ where }: { where: { trackedWorkspaceId: number } }) =>
        data.everyoneGrants.filter(
          (grant) => grant.trackedWorkspaceId === where.trackedWorkspaceId,
        ).length,
    },
    workspaceInstance: {
      count: async ({
        where,
      }: {
        where: {
          trackedWorkspaceId: number;
          actorUserId: number;
          state: { in: string[] };
        };
      }) =>
        data.instances.filter(
          (instance) =>
            instance.trackedWorkspaceId === where.trackedWorkspaceId &&
            instance.actorUserId === where.actorUserId &&
            where.state.in.includes(instance.state),
        ).length,
    },
    sharedConnectionChatClaim: {
      findUnique: async ({
        where,
      }: {
        where: { userId_chatId: { userId: number; chatId: string } };
      }) =>
        data.chatClaims.find(
          (claim) =>
            claim.userId === where.userId_chatId.userId &&
            claim.chatId === where.userId_chatId.chatId,
        ) ?? null,
      create: async ({
        data: row,
      }: {
        data: { userId: number; chatId: string; trackedWorkspaceId: number };
      }) => {
        const created = { ...row, createdAt: new Date() };
        data.chatClaims.push(created);
        return created;
      },
      // The person's latest chat in a project (CAN-6253).
      findFirst: async ({
        where,
      }: {
        where: { userId: number; trackedWorkspaceId: number };
      }) =>
        data.chatClaims
          .filter(
            (claim) =>
              claim.userId === where.userId &&
              claim.trackedWorkspaceId === where.trackedWorkspaceId,
          )
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ??
        null,
    },
    user: {
      findUnique: async ({ where }: { where: { id: number } }) => {
        const name = data.users.get(where.id);
        return name === undefined ? null : { name };
      },
    },
    organizationCapabilityDefaults: {
      findUnique: async ({ where }: { where: { organizationId: number } }) =>
        data.defaults.has(where.organizationId)
          ? {
              items: [],
              connectorItems: data.defaults.get(where.organizationId),
              revision: 1,
            }
          : null,
    },
    mcpConnection: {
      findMany: async ({
        where,
      }: {
        where: { externalId: { in: string[] }; ownerOrganizationId: number };
      }) =>
        data.connections.filter(
          (row) =>
            where.externalId.in.includes(row.externalId) &&
            row.ownerOrganizationId === where.ownerOrganizationId,
        ),
    },
  };
  return db as unknown as Prisma.TransactionClient;
}

const store = () => createPrismaSharedConnectionStore(fakeDb());

function desktop(userId: number, userApiKeyId: number): WebCoreSession {
  return {
    auth: { kind: 'desktop-key', userApiKeyId },
    principalId: `user:${userId}`,
    user: { id: userId, isAnonymous: false },
  } as unknown as WebCoreSession;
}

async function issue(
  session: WebCoreSession,
  params: {
    projectId: string;
    chatId: string;
    run?: 'scheduled';
    writes?: Record<string, string[]>;
  },
) {
  const operation =
    WEB_CORE_SHARED_CONNECTION_HANDLERS[
      'core.integration.sharedConnection.session.issue'
    ];
  if (!operation) throw new Error('no handler');
  return SharedConnectionSessionIssueResultSchema.parse(
    await operation.handle({ session, params }),
  );
}

async function refusal(
  session: WebCoreSession,
  params: Parameters<typeof issue>[1],
): Promise<{ kind: string; code?: string; message: string }> {
  try {
    await issue(session, params);
  } catch (error) {
    const payload = (
      error as { payload?: { kind: string; code?: string; message: string } }
    ).payload;
    if (payload) return payload;
    throw error;
  }
  throw new Error('the claim was issued');
}

const call = (
  caller: { userId: number; apiKeyId: number },
  connectionId: string,
  claimToken: string | null,
) => {
  const connection = data.connections.find(
    (row) => row.externalId === connectionId,
  );
  if (!connection) throw new Error('no connection');
  return authorizeSharedConnectionCall(store(), {
    caller,
    connection: {
      externalId: connection.externalId,
      ownerOrganizationId: connection.ownerOrganizationId,
      name: connection.label ?? connection.displayName,
      enabledTools: connection.enabledTools,
      readOnlyTools: connection.readOnlyTools ?? null,
    },
    claimToken,
  });
};

beforeEach(() => {
  data = seed();
  queuedNotices.splice(0);
  setSharedConnectionStoreForTests(store());
});
afterAll(() => setSharedConnectionStoreForTests(null));

describe('issuing a claim (CAN-6243, CAN-6247)', () => {
  it('leaves retired Slack out of a claim even with a current project binding', async () => {
    const row = data.connections.find(
      (connection) => connection.externalId === NOTION,
    );
    if (!row) throw new Error('missing connection fixture');
    row.serverKey = 'slack';
    row.identityKind = 'BOT';
    const issued = await issue(desktop(ALICE, ALICE_KEY), {
      projectId: ACME_WEB,
      chatId: 'chat-web',
    });
    expect(issued.connections).toEqual([]);
  });

  it('is granted to a signed-in desktop session', () => {
    const grants = webCoreGrants('user:alice', {
      kind: 'desktop-key',
      userApiKeyId: ALICE_KEY,
    });
    const definition =
      CORE_INTEGRATION_SHARED_CONNECTION_INSTRUCTION_DEFINITIONS[
        'core.integration.sharedConnection.session.issue'
      ];
    for (const grant of definition.requiredGrants)
      expect(grants.has(grant)).toBe(true);
  });

  it('gives a person on the project its connections, with limits', async () => {
    const issued = await issue(desktop(ALICE, ALICE_KEY), {
      projectId: ACME_WEB,
      chatId: 'chat-web',
    });
    expect(issued.project).toEqual({ id: ACME_WEB, name: 'Acme web' });
    expect(issued.connections).toEqual([
      expect.objectContaining({
        id: NOTION,
        name: 'Acme Notion',
        identityKind: 'user',
        routeId: 'route-notion',
        tools: ['read_channel'],
      }),
    ]);
    const mobile = await issue(desktop(ALICE, ALICE_KEY), {
      projectId: ACME_MOBILE,
      chatId: 'chat-mobile',
    });
    expect(mobile.connections.map((row) => row.id)).toEqual([LINEAR]);
  });

  it('counts a team grant, but not seeing the project or the everyone grant', async () => {
    expect(
      (await issue(desktop(DAN, DAN_KEY), { projectId: ACME_WEB, chatId: 'd' }))
        .connections,
    ).toHaveLength(1);
    for (const userId of [BOB, CAROL])
      expect(
        await refusal(desktop(userId, BOB_KEY), {
          projectId: ACME_WEB,
          chatId: `chat-${userId}`,
        }),
      ).toMatchObject({
        kind: 'permission_denied',
        code: 'core.integration.sharedConnection.notOnProject',
      });
    // Another organization's project is not even admitted to exist.
    expect(
      await refusal(desktop(ALICE, ALICE_KEY), {
        projectId: OTHER_ORG_PROJECT,
        chatId: 'chat-other',
      }),
    ).toMatchObject({ kind: 'not_found' });
  });

  it('needs the project set up for the person and a desktop key', async () => {
    data.instances = data.instances.filter(
      (instance) =>
        !(instance.actorUserId === ALICE && instance.trackedWorkspaceId === 2),
    );
    expect(
      await refusal(desktop(ALICE, ALICE_KEY), {
        projectId: ACME_MOBILE,
        chatId: 'chat-mobile',
      }),
    ).toMatchObject({
      code: 'core.integration.sharedConnection.projectNotSetUp',
    });
    const browser = {
      ...desktop(ALICE, ALICE_KEY),
      auth: { kind: 'browser', sessionId: 1 },
    } as unknown as WebCoreSession;
    expect(
      await refusal(browser, { projectId: ACME_WEB, chatId: 'chat-web' }),
    ).toMatchObject({
      code: 'core.integration.sharedConnection.desktopOnly',
    });
  });

  it('keeps a chat in the project it was first claimed in', async () => {
    await issue(desktop(ALICE, ALICE_KEY), {
      projectId: ACME_MOBILE,
      chatId: 'chat-1',
    });
    expect(
      await refusal(desktop(ALICE, ALICE_KEY), {
        projectId: ACME_WEB,
        chatId: 'chat-1',
      }),
    ).toMatchObject({
      code: 'core.integration.sharedConnection.chatInOtherProject',
    });
    // The same chat in its own project is claimed again freely.
    await issue(desktop(ALICE, ALICE_KEY), {
      projectId: ACME_MOBILE,
      chatId: 'chat-1',
    });
  });

  it('never names a private project to someone who cannot see it', async () => {
    for (const state of ['ACTIVE', 'ARCHIVED'] as const) {
      const project = data.projects.find(
        (row) => row.externalId === ACME_PRIVATE,
      );
      if (project) project.state = state;
      const refused = await refusal(desktop(BOB, BOB_KEY), {
        projectId: ACME_PRIVATE,
        chatId: `chat-${state}`,
      });
      expect(refused).toMatchObject({ kind: 'not_found' });
      expect(refused.message).not.toContain('Acme secret');
    }
  });

  it('refuses an archived project', async () => {
    const project = data.projects.find((row) => row.externalId === ACME_WEB);
    if (project) project.state = 'ARCHIVED';
    expect(
      await refusal(desktop(ALICE, ALICE_KEY), {
        projectId: ACME_WEB,
        chatId: 'chat-web',
      }),
    ).toMatchObject({
      code: 'core.integration.sharedConnection.projectArchived',
    });
  });
});

describe('the proxy decides every call (CAN-6243, CAN-6248)', () => {
  const alice = { userId: ALICE, apiKeyId: ALICE_KEY };
  const claimFor = async (projectId: string, chatId: string) =>
    (await issue(desktop(ALICE, ALICE_KEY), { projectId, chatId })).claim;

  it('serves a project’s connection to its claim, within its limit', async () => {
    const decision = await call(alice, NOTION, await claimFor(ACME_WEB, 'w'));
    expect(decision).toMatchObject({ ok: true, tools: ['read_channel'] });
    if (!decision.ok) throw new Error('refused');
    const gate = new McpToolGate(decision.tools, decision.toolRefusalMessage);
    expect(
      gate.filterToolsListResponse({
        jsonrpc: '2.0',
        id: 1,
        result: {
          tools: [{ name: 'read_channel' }, { name: 'post_message' }],
        },
      }),
    ).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { tools: [{ name: 'read_channel' }] },
    });
    expect(
      gate.rejectDisabledToolCall({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'post_message' },
      }),
    ).toEqual({
      jsonrpc: '2.0',
      id: 2,
      error: {
        code: -32602,
        message:
          'post_message is turned off for Acme Notion in the project Acme web.',
      },
    });
  });

  it('never lets one project’s claim reach another project’s connection', async () => {
    // Linear is on Acme mobile only; Alice is on both projects.
    expect(
      await call(alice, LINEAR, await claimFor(ACME_WEB, 'w')),
    ).toMatchObject({ ok: false, reason: 'notInProject' });
    // Notion is switched off on Acme mobile.
    expect(
      await call(alice, NOTION, await claimFor(ACME_MOBILE, 'm')),
    ).toMatchObject({ ok: false, reason: 'notInProject' });
    // Another organization's connection, with an Acme claim.
    expect(
      await call(alice, OTHER_ORG_GITHUB, await claimFor(ACME_MOBILE, 'm')),
    ).toMatchObject({ ok: false, reason: 'otherOrganization' });
  });

  it('refuses a missing, forged, other person’s or other key’s claim', async () => {
    const claim = await claimFor(ACME_WEB, 'w');
    expect(await call(alice, NOTION, null)).toMatchObject({
      ok: false,
      reason: 'claimInvalid',
    });
    expect(await call(alice, NOTION, `${claim}x`)).toMatchObject({
      ok: false,
      reason: 'claimInvalid',
    });
    expect(
      await call({ userId: BOB, apiKeyId: BOB_KEY }, NOTION, claim),
    ).toMatchObject({ ok: false, reason: 'claimInvalid' });
    expect(
      await call({ userId: ALICE, apiKeyId: 999 }, NOTION, claim),
    ).toMatchObject({ ok: false, reason: 'claimInvalid' });
  });

  it('applies a removal on the very next call', async () => {
    const claim = await claimFor(ACME_WEB, 'w');
    expect(await call(alice, NOTION, claim)).toMatchObject({ ok: true });

    // The connection leaves the project's set.
    data.defaults.set(ACME_ORG.id, []);
    expect(await call(alice, NOTION, claim)).toMatchObject({
      ok: false,
      reason: 'notInProject',
    });
    data.defaults.set(ACME_ORG.id, [{ kind: 'connector', id: NOTION }]);

    // The person is removed from the project.
    data.userGrants = data.userGrants.filter(
      (grant) => grant.trackedWorkspaceId !== 1,
    );
    const removed = await call(alice, NOTION, claim);
    expect(removed).toMatchObject({ ok: false, reason: 'notOnProject' });
    if (!removed.ok)
      expect(removed.message).toBe(
        "You aren't on the project Acme web any more, so you can't use Acme Notion. Ask a project admin to add you.",
      );
    data.userGrants.push({ trackedWorkspaceId: 1, userId: ALICE });

    // The project is archived.
    const project = data.projects.find((row) => row.externalId === ACME_WEB);
    if (project) project.state = 'ARCHIVED';
    expect(await call(alice, NOTION, claim)).toMatchObject({
      ok: false,
      reason: 'projectArchived',
    });
  });
});

describe('the usage record (CAN-6249)', () => {
  const rows: {
    id: bigint;
    createdAt: Date;
    data: Record<string, unknown>;
  }[] = [];
  const usageDb = {
    sharedConnectionUsageEvent: {
      create: async ({ data: row }: { data: Record<string, unknown> }) => {
        rows.push({
          id: BigInt(rows.length + 1),
          createdAt: new Date(),
          data: row,
        });
        return row;
      },
      findMany: async ({
        where,
        take,
      }: {
        where: { createdAt: { lt: Date } };
        take: number;
      }) =>
        rows
          .filter((row) => row.createdAt < where.createdAt.lt)
          .slice(0, take)
          .map((row) => ({ id: row.id })),
      deleteMany: async ({ where }: { where: { id: { in: bigint[] } } }) => {
        const before = rows.length;
        for (const id of where.id.in) {
          const index = rows.findIndex((row) => row.id === id);
          if (index >= 0) rows.splice(index, 1);
        }
        return { count: before - rows.length };
      },
    },
  } as unknown as Prisma.TransactionClient;

  beforeEach(() => rows.splice(0));

  it('records who, which project and chat, and what, from the claim', async () => {
    const claim = (
      await issue(desktop(ALICE, ALICE_KEY), {
        projectId: ACME_WEB,
        chatId: 'chat-web',
      })
    ).claim;
    const decision = await call(
      { userId: ALICE, apiKeyId: ALICE_KEY },
      NOTION,
      claim,
    );
    if (!decision.ok) throw new Error('refused');
    const tool = jsonRpcCall({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'read_channel', arguments: { secret: 'never kept' } },
    });
    expect(tool).toEqual({ method: 'tools/call', id: 3, tool: 'read_channel' });
    await recordSharedConnectionUse(
      {
        organizationId: decision.project.organizationId,
        connection: { id: 1, name: 'Acme Notion' },
        userId: ALICE,
        project: {
          trackedWorkspaceId: decision.project.trackedWorkspaceId,
          name: decision.project.name,
        },
        chatId: decision.claim.chat,
        runKind: decision.claim.run,
        method: tool?.method ?? '',
        tool: tool?.tool ?? null,
        outcome: 'ALLOWED',
        reason: null,
      },
      usageDb,
    );
    expect(rows.map((row) => row.data)).toEqual([
      {
        organizationId: ACME_ORG.id,
        connectionId: 1,
        connectionName: 'Acme Notion',
        userId: ALICE,
        trackedWorkspaceId: 1,
        projectName: 'Acme web',
        chatId: 'chat-web',
        runKind: 'attended',
        method: 'tools/call',
        tool: 'read_channel',
        outcome: 'ALLOWED',
        reason: null,
      },
    ]);
    // Arguments and results are never part of a record.
    expect(JSON.stringify(rows.map((row) => row.data))).not.toContain(
      'never kept',
    );
  });

  it('keeps uses for 180 days', async () => {
    const now = new Date('2026-11-17T00:00:00Z');
    rows.push(
      { id: BigInt(1), createdAt: new Date('2026-05-01T00:00:00Z'), data: {} },
      { id: BigInt(2), createdAt: new Date('2026-06-01T00:00:00Z'), data: {} },
    );
    expect(
      await pruneExpiredSharedConnectionUsage({ now, batchSize: 10 }, usageDb),
    ).toEqual({ deleted: 1, hasMore: false });
    expect(rows.map((row) => row.id)).toEqual([BigInt(2)]);
  });
});

describe('scheduled runs (CAN-6252)', () => {
  beforeEach(() => toolListings.splice(0));

  it('lets a scheduled run call read-only tools and the writes it was allowed, nothing else', async () => {
    const { claim } = await issue(desktop(ALICE, ALICE_KEY), {
      projectId: ACME_MOBILE,
      chatId: 'nightly-triage',
      run: 'scheduled',
      writes: { [LINEAR]: ['create_issue'], [NOTION]: ['post_message'] },
    });
    const decision = await call(
      { userId: ALICE, apiKeyId: ALICE_KEY },
      LINEAR,
      claim,
    );
    if (!decision.ok) throw new Error(decision.message);
    expect(decision.claim.run).toBe('scheduled');
    // Notion isn't in force on Acme mobile, so its writes aren't carried.
    expect(decision.claim.w).toEqual({ [LINEAR]: ['create_issue'] });
    expect(decision.writeRefusal('list_issues')).toBeNull();
    expect(decision.writeRefusal('create_issue')).toBeNull();
    expect(decision.writeRefusal('delete_issue')).toMatch(
      /delete_issue changes something in Linear, and this scheduled run wasn't allowed to/,
    );
    // Linear's hints were read an hour ago, so they were trusted as they are.
    expect(toolListings).toEqual([]);
  });

  it('never limits an attended chat by a write list', async () => {
    const { claim } = await issue(desktop(ALICE, ALICE_KEY), {
      projectId: ACME_MOBILE,
      chatId: 'attended-chat',
    });
    const decision = await call(
      { userId: ALICE, apiKeyId: ALICE_KEY },
      LINEAR,
      claim,
    );
    if (!decision.ok) throw new Error(decision.message);
    expect(decision.writeRefusal('delete_issue')).toBeNull();
  });

  it('reads a connection’s read-only hints before a scheduled run when it never has; until then every tool is a write', async () => {
    const { claim } = await issue(desktop(ALICE, ALICE_KEY), {
      projectId: ACME_WEB,
      chatId: 'nightly-digest',
      run: 'scheduled',
    });
    expect(toolListings).toEqual([NOTION]);
    const decision = await call(
      { userId: ALICE, apiKeyId: ALICE_KEY },
      NOTION,
      claim,
    );
    if (!decision.ok) throw new Error(decision.message);
    expect(decision.writeRefusal('read_channel')).toBeNull();
    expect(decision.writeRefusal('post_message')).not.toBeNull();
  });

  it('refuses a write list on an attended claim', async () => {
    expect(
      (
        await refusal(desktop(ALICE, ALICE_KEY), {
          projectId: ACME_MOBILE,
          chatId: 'attended-chat',
          writes: { [LINEAR]: ['create_issue'] },
        } as never)
      ).kind,
    ).toBe('invalid_argument');
  });
});

describe('when someone leaves (CAN-6253)', () => {
  const alice = { userId: ALICE, apiKeyId: ALICE_KEY };
  const scheduled = {
    projectId: ACME_MOBILE,
    chatId: 'nightly-triage',
    run: 'scheduled' as const,
  };
  const departed =
    'Alice Example is no longer on this project, so this scheduled run can’t use its shared connections.';

  it('refuses the scheduled runs of someone who left the organization by name, and tells the project’s admins', async () => {
    const { claim } = await issue(desktop(ALICE, ALICE_KEY), scheduled);
    const pinnedAt = data.chatClaims.find(
      (pin) => pin.userId === ALICE && pin.trackedWorkspaceId === 2,
    )?.createdAt;
    // Alice leaves Acme; her desktop keeps firing the run.
    data.members = data.members.filter((member) => member.userId !== ALICE);

    expect(await refusal(desktop(ALICE, ALICE_KEY), scheduled)).toMatchObject({
      code: 'core.integration.sharedConnection.notOnProject',
      message: departed,
    });
    // A claim it already held is refused on its next call too.
    expect(await call(alice, LINEAR, claim)).toMatchObject({
      ok: false,
      reason: 'notOnProject',
      message: departed,
    });
    // Each refusal asks for the same notice, counted once since Alice last
    // started a chat there.
    expect(queuedNotices).toHaveLength(2);
    for (const queued of queuedNotices)
      expect(queued).toEqual({
        notice: {
          organizationId: ACME_ORG.id,
          kind: 'memberDeparted',
          connection: null,
          project: { trackedWorkspaceId: 2, name: 'Acme mobile' },
          userId: ALICE,
          tool: null,
        },
        since: pinnedAt,
      });
  });

  it('does the same for someone taken off the project who is still in the organization', async () => {
    await issue(desktop(ALICE, ALICE_KEY), scheduled);
    data.userGrants = data.userGrants.filter(
      (grant) => !(grant.userId === ALICE && grant.trackedWorkspaceId === 2),
    );
    expect(await refusal(desktop(ALICE, ALICE_KEY), scheduled)).toMatchObject({
      code: 'core.integration.sharedConnection.notOnProject',
      message: departed,
    });
    expect(queuedNotices).toHaveLength(1);
  });

  it('tells no one about someone who was never on the project, or a chat someone attends', async () => {
    // Bob can see Acme web but was never added, so never used it.
    expect(
      (
        await refusal(desktop(BOB, BOB_KEY), {
          projectId: ACME_WEB,
          chatId: 'bob-nightly',
          run: 'scheduled',
        })
      ).message,
    ).toBe(
      "You aren't on the project Acme web, so you can't use its shared connections. Ask a project admin to add you.",
    );
    // Alice left, but her attended chat is answered as before.
    await issue(desktop(ALICE, ALICE_KEY), scheduled);
    data.members = data.members.filter((member) => member.userId !== ALICE);
    expect(
      await refusal(desktop(ALICE, ALICE_KEY), {
        projectId: ACME_MOBILE,
        chatId: 'attended-chat',
      }),
    ).toMatchObject({ kind: 'not_found' });
    expect(queuedNotices).toEqual([]);
  });
});

describe('when a sign-in expires (CAN-6253)', () => {
  interface Notice {
    connectionId: number | null;
    kind: string;
    createdAt: Date;
  }
  /** An organization connection the cron finds, and the notices it queued. */
  function outbox(
    rows: {
      id: number;
      status: 'CONNECTED' | 'REAUTH_REQUIRED';
      connectedAt: Date | null;
    }[],
  ) {
    const notices: Notice[] = [];
    let clock = 0;
    const tx = {
      $executeRaw: async () => 0,
      user: { findUnique: async () => null },
      sharedConnectionAdminNotice: {
        findFirst: async ({
          where,
        }: {
          where: {
            kind: string;
            connectionId: number | null;
            createdAt: { gte: Date };
          };
        }) =>
          notices.find(
            (notice) =>
              notice.kind === where.kind &&
              notice.connectionId === where.connectionId &&
              notice.createdAt >= where.createdAt.gte,
          ) ?? null,
        create: async ({ data: row }: { data: Omit<Notice, 'createdAt'> }) => {
          clock += 1;
          // A minute apart, so a reconnect can land between two notices.
          notices.push({
            ...row,
            createdAt: new Date(Date.now() + clock * 60_000),
          });
          return row;
        },
      },
    };
    const db = {
      $transaction: async <T>(run: (client: typeof tx) => Promise<T>) =>
        run(tx),
      mcpConnection: {
        findMany: async (args: {
          where: { id: { gt: number } };
          take: number;
        }) =>
          rows
            .filter(
              (row) =>
                row.status === 'REAUTH_REQUIRED' && row.id > args.where.id.gt,
            )
            .sort((a, b) => a.id - b.id)
            .slice(0, args.take)
            .map((row) => ({
              id: row.id,
              ownerOrganizationId: ACME_ORG.id,
              displayName: 'Linear',
              label: 'Acme Linear',
              connectedAt: row.connectedAt,
              adminNotices: notices
                .filter(
                  (notice) =>
                    notice.connectionId === row.id &&
                    notice.kind === 'connectionNeedsSignIn',
                )
                .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
                .slice(0, 1)
                .map(({ createdAt }) => ({ createdAt })),
            })),
      },
    };
    return {
      notices,
      sweep: (batchSize?: number) =>
        queueSharedConnectionExpiryNotices({
          db: db as unknown as RootPrismaClient,
          ...(batchSize === undefined ? {} : { batchSize }),
        }),
    };
  }

  it('emails the organization’s admins once per expiry, and again after a reconnect expires', async () => {
    const linear = {
      id: 2,
      status: 'REAUTH_REQUIRED' as 'CONNECTED' | 'REAUTH_REQUIRED',
      connectedAt: new Date(Date.UTC(2026, 9, 1)),
    };
    const notion = {
      id: 1,
      status: 'CONNECTED' as const,
      connectedAt: new Date(Date.UTC(2026, 9, 1)),
    };
    const { notices, sweep } = outbox([linear, notion]);
    await sweep();
    await sweep();
    expect(notices).toEqual([
      expect.objectContaining({
        kind: 'connectionNeedsSignIn',
        connectionId: 2,
        connectionName: 'Acme Linear',
      }),
    ]);
    // An admin reconnects it after the notice, and that sign-in expires too.
    linear.connectedAt = new Date(
      (notices[0]?.createdAt.getTime() ?? 0) + 1000,
    );
    await sweep();
    await sweep();
    expect(notices.map((notice) => notice.connectionId)).toEqual([2, 2]);
  });

  it('still tells admins about a new expiry behind a full batch of ones already told', async () => {
    const at = new Date(Date.UTC(2026, 9, 1));
    const told = [1, 2, 3].map((id) => ({
      id,
      status: 'REAUTH_REQUIRED' as 'CONNECTED' | 'REAUTH_REQUIRED',
      connectedAt: at,
    }));
    const later = {
      id: 4,
      status: 'CONNECTED' as 'CONNECTED' | 'REAUTH_REQUIRED',
      connectedAt: at,
    };
    const { notices, sweep } = outbox([...told, later]);
    await sweep(2);
    await sweep(2);
    expect(notices.map((notice) => notice.connectionId)).toEqual([1, 2, 3]);
    // Nobody reconnects those; a later connection expires.
    later.status = 'REAUTH_REQUIRED';
    await sweep(2);
    expect(notices.map((notice) => notice.connectionId)).toEqual([1, 2, 3, 4]);
  });

  it('names the connection and nothing about a person in the email', () => {
    expect(
      sharedConnectionNoticeEmail(
        {
          externalId: '00000000-0000-4000-8000-0000000000f1',
          kind: 'connectionNeedsSignIn',
          connectionName: 'Acme Linear',
          projectName: null,
          personName: null,
          tool: null,
          organization: { externalId: ACME_ORG.externalId, name: 'Acme' },
        },
        [{ email: 'admin@acme.example', name: 'Ada' }],
        'https://app.example',
      )?.data,
    ).toEqual({
      kind: 'connectionNeedsSignIn',
      connectionName: 'Acme Linear',
      organizationName: 'Acme',
      pageUrl: `https://app.example/organization/${ACME_ORG.externalId}/settings?tab=integrations`,
    });
  });
});
