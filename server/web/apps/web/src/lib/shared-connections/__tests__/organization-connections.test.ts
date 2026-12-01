/**
 * The connections an organization holds (CAN-6245). Only its owners and
 * admins list and manage them; a plain member is refused and a stranger is
 * not told the organization exists. The list says which projects use each
 * connection. Removing one takes it out of the organization's defaults and
 * every project (added, switched off and limited) under a new revision, so a
 * deleted connection is never left bound anywhere. Slack uses a personal
 * sign-in. A break here lets a member manage
 * the organization's credentials or leaves a removed connection bound.
 *
 * Archiving a project offers its owners and admins the connections no active
 * project uses any more, and an admin demoted while a reconnect starts never
 * rewrites the organization's connection (CAN-6253).
 */
jest.mock('server-only', () => ({}));

interface Row {
  id: number;
  externalId: string;
  routeId?: string;
  ownerOrganizationId: number;
  serverKey: string;
  configId: string;
  displayName: string;
  label: string | null;
  identityKind: 'USER' | 'BOT';
  status: 'CONNECTED' | 'DISCONNECTED' | 'PENDING' | 'REAUTH_REQUIRED';
  connectedAt: Date | null;
  clientRegistrationId: number | null;
  connectedByUser: { name: string } | null;
}

const ORG = { id: 1, externalId: '00000000-0000-4000-8000-0000000000a1' };
const ADMIN = 10;
const MEMBER = 11;
const STRANGER = 12;
const LINEAR = '00000000-0000-4000-8000-0000000000c1';
const GITHUB = '00000000-0000-4000-8000-0000000000c2';
const WEB = '00000000-0000-4000-8000-0000000000b1';
const MOBILE = '00000000-0000-4000-8000-0000000000b2';

const retired: number[] = [];
const started: unknown[] = [];
/** The admin's own connections (CAN-6251). */
const OWN_ROWS = [
  { serverKey: 'sentry', displayName: 'Sentry', label: null },
  { serverKey: 'slack', displayName: 'Slack', label: null },
  { serverKey: 'notion', displayName: 'Notion', label: null },
  { serverKey: 'notion', displayName: 'Notion', label: 'Second' },
  { serverKey: 'linear', displayName: 'Linear', label: 'My Linear' },
];
const world = {
  /**
   * The signing-in admin's role as a write reads and holds it: a demotion
   * that landed after the first check (CAN-6253).
   */
  heldRole: 'ADMIN',
  /** A concurrent sign-in that commits while a removal waits on the lock. */
  onLock: undefined as (() => void) | undefined,
  beforeProjectWrite: undefined as ((id: number) => void) | undefined,
  connections: [] as Row[],
  defaults: { connectorItems: [] as unknown, revision: 1 } as {
    connectorItems: unknown;
    revision: number;
  } | null,
  projects: [] as {
    id: number;
    externalId: string;
    name: string;
    state: string;
    visibility?: string;
    purpose?: string;
    capabilitySetup: unknown;
    capabilitySetupRevision: number;
  }[],
};

/**
 * What the hosted connections service's sign-in wrote, and
 * where it sent requests on the way.
 */
const signIn = {
  rows: [] as Record<string, unknown>[],
  outbound: [] as string[],
};

function reset(): void {
  retired.splice(0);
  started.splice(0);
  signIn.rows = [];
  signIn.outbound = [];
  world.heldRole = 'ADMIN';
  world.onLock = undefined;
  world.beforeProjectWrite = undefined;
  world.connections = [
    {
      id: 1,
      externalId: LINEAR,
      ownerOrganizationId: ORG.id,
      serverKey: 'linear',
      configId: 'org-aaaa',
      displayName: 'Linear',
      label: 'Acme Linear',
      identityKind: 'USER',
      status: 'CONNECTED',
      connectedAt: new Date('2026-11-01T00:00:00Z'),
      clientRegistrationId: null,
      connectedByUser: { name: 'Dana' },
    },
    {
      id: 2,
      externalId: GITHUB,
      ownerOrganizationId: ORG.id,
      serverKey: 'github',
      configId: 'org-bbbb',
      displayName: 'GitHub',
      label: null,
      identityKind: 'USER',
      status: 'CONNECTED',
      connectedAt: null,
      clientRegistrationId: null,
      // The person who connected it was deleted; it keeps working.
      connectedByUser: null,
    },
  ];
  world.defaults = {
    connectorItems: [{ kind: 'connector', id: LINEAR }],
    revision: 1,
  };
  const setup = (connectors: unknown) => ({
    version: 1,
    added: [],
    removed: [],
    dismissedRecommendations: [],
    connectors,
  });
  world.projects = [
    {
      id: 1,
      externalId: WEB,
      name: 'Acme web',
      state: 'ACTIVE',
      visibility: 'ORGANIZATION',
      purpose: 'PROJECT',
      capabilitySetup: setup({
        added: [{ kind: 'connector', id: GITHUB }],
        removed: [],
        limits: { [LINEAR]: ['list_issues'] },
      }),
      capabilitySetupRevision: 3,
    },
    {
      id: 2,
      externalId: MOBILE,
      name: 'Acme mobile',
      state: 'ACTIVE',
      visibility: 'ORGANIZATION',
      purpose: 'PROJECT',
      capabilitySetup: setup({
        added: [],
        removed: [{ kind: 'connector', id: LINEAR }],
        limits: {},
      }),
      capabilitySetupRevision: 5,
    },
  ];
}

const db = {
  organization: {
    findFirst: async ({ where }: { where: { externalId: string } }) =>
      where.externalId === ORG.externalId ? ORG : null,
  },
  organizationUser: {
    findUnique: async ({
      where,
    }: {
      where: { organizationId_userId: { userId: number } };
    }) => {
      const userId = where.organizationId_userId.userId;
      return userId === ADMIN
        ? { role: 'ADMIN' }
        : userId === MEMBER
          ? { role: 'MEMBER' }
          : null;
    },
  },
  mcpConnection: {
    findMany: async (args?: {
      where?: {
        ownerType?: string;
        userId?: number;
        serverKey?: { in: string[] };
      };
    }) =>
      args?.where?.ownerType === 'USER'
        ? args.where.userId === ADMIN
          ? OWN_ROWS.filter((row) =>
              (args.where?.serverKey?.in ?? []).includes(row.serverKey),
            )
          : []
        : [...world.connections],
    findFirst: async ({
      where,
    }: {
      where: { externalId?: string; routeId?: string };
    }) =>
      world.connections.find((row) =>
        where.externalId !== undefined
          ? row.externalId === where.externalId
          : where.routeId !== undefined && row.routeId === where.routeId,
      ) ?? null,
    delete: async ({ where }: { where: { id: number } }) => {
      const removed = world.connections.find((row) => row.id === where.id);
      world.connections = world.connections.filter(
        (row) => row.id !== where.id,
      );
      return removed;
    },
    update: async ({
      where,
      data,
    }: {
      where: { id: number };
      data: { status?: Row['status'] };
    }) => {
      const row = world.connections.find((entry) => entry.id === where.id);
      if (row && data.status) row.status = data.status;
      return row;
    },
    // A connection the hosted connections service creates.
    create: async ({ data }: { data: Record<string, unknown> }) => {
      const row = {
        userId: null,
        ...data,
        id: 100 + signIn.rows.length,
        externalId: '00000000-0000-4000-8000-0000000000e1',
      };
      signIn.rows.push(row);
      return row;
    },
  },
  mcpOAuthPendingFlow: { deleteMany: async () => ({ count: 0 }) },
  brand: { findUnique: async () => ({ id: 3, key: 'canopy' }) },
  $queryRaw: async () => [{ role: world.heldRole }],
  organizationCapabilityDefaults: {
    createMany: async () => {
      if (world.defaults) return { count: 0 };
      world.defaults = { connectorItems: [], revision: 1 };
      return { count: 1 };
    },
    findUnique: async () => (world.defaults ? { ...world.defaults } : null),
    updateMany: async ({
      where,
      data,
    }: {
      where: { revision: number };
      data: { connectorItems: unknown };
    }) => {
      if (!world.defaults || where.revision !== world.defaults.revision)
        return { count: 0 };
      world.defaults = {
        connectorItems: data.connectorItems,
        revision: world.defaults.revision + 1,
      };
      return { count: 1 };
    },
  },
  trackedWorkspace: {
    findMany: async (args?: { where?: { state?: string } }) =>
      world.projects
        .filter(
          (project) =>
            args?.where?.state === undefined ||
            project.state === args.where.state,
        )
        .map((project) => ({ ...project })),
    findFirst: async ({
      where,
    }: {
      where: { id: number; state: string; archivedAt: null };
    }) => {
      const project = world.projects.find(
        (row) => row.id === where.id && row.state === where.state,
      );
      return project ? { ...project } : null;
    },
    findUnique: async ({ where }: { where: { id: number } }) => {
      const project = world.projects.find((row) => row.id === where.id);
      return project ? { ...project } : null;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: { id: number; capabilitySetupRevision: number };
      data: { capabilitySetup?: unknown };
    }) => {
      // An editor saving between the read and this write (CAN-6245 review).
      world.beforeProjectWrite?.(where.id);
      const project = world.projects.find((row) => row.id === where.id);
      if (
        !project ||
        project.capabilitySetupRevision !== where.capabilitySetupRevision
      )
        return { count: 0 };
      if ('capabilitySetup' in data)
        project.capabilitySetup = data.capabilitySetup;
      project.capabilitySetupRevision += 1;
      return { count: 1 };
    },
  },
  $transaction: async <T>(run: (tx: unknown) => Promise<T>) => run(db),
  $executeRaw: async () => {
    world.onLock?.();
    return 0;
  },
};

jest.mock('@/lib/prisma', () => ({
  get prisma() {
    return db;
  },
}));
jest.mock('@/lib/mcp-connections/service', () => ({
  // A start leaves a pending organization connection and a sign-in.
  startConnection: async (input: unknown) => {
    started.push(input);
    world.connections.push({
      id: 3,
      externalId: '00000000-0000-4000-8000-0000000000c9',
      ownerOrganizationId: 1,
      serverKey: 'notion',
      configId: 'org-cccc',
      displayName: 'Notion',
      label: null,
      identityKind: 'USER',
      status: 'PENDING',
      connectedAt: null,
      clientRegistrationId: null,
      connectedByUser: { name: 'Dana' },
    });
    return {
      authorizationUrl: 'https://linear.app/oauth',
      signInPath: '/api/mcp-connections/authorize?state=s',
      pendingOrganizationConnectionId: '00000000-0000-4000-8000-0000000000c9',
    };
  },
  disconnectConnectionRow: async (
    tx: { mcpConnection: typeof db.mcpConnection },
    row: { id: number },
  ) =>
    tx.mcpConnection.update({
      where: { id: row.id },
      data: { status: 'DISCONNECTED' },
    }),
  deleteUnreferencedPrivateRegistration: async (_tx: unknown, id: number) => {
    retired.push(id);
  },
  lockOrganizationConnection: async (tx: { $executeRaw: () => unknown }) =>
    tx.$executeRaw(),
}));

// Who may use which project's shared connections (CAN-6247), and what each
// project holds: a member on Acme web, which holds Linear (CAN-6252).
jest.mock('@/lib/shared-connections/use-policy', () => ({
  canUseProjectSharedConnections: async (userId: number, projectId: string) =>
    userId === 11 && projectId === '00000000-0000-4000-8000-0000000000b1'
      ? {
          ok: true,
          project: {
            trackedWorkspaceId: 1,
            externalId: projectId,
            name: 'Acme web',
            organizationId: 1,
            organizationExternalId: '00000000-0000-4000-8000-0000000000a1',
          },
        }
      : { ok: false, reason: 'notOnProject' },
}));
jest.mock('@/lib/curated-mcp/catalog-service', () => ({
  listActiveCuratedServers: async () => [
    { key: 'linear', name: 'Linear', url: 'https://mcp.linear.app/mcp' },
    { key: 'notion', name: 'Notion' },
    // A person's own Slack signs in to Slack's hosted MCP server.
    { key: 'slack', name: 'Slack', url: 'https://mcp.slack.com/mcp' },
    // Several endpoints: the share can't choose one yet.
    {
      key: 'sentry',
      name: 'Sentry',
      urlOptions: [
        { url: 'https://us.sentry.example/mcp' },
        { url: 'https://eu.sentry.example/mcp' },
      ],
    },
  ],
  getCuratedMcpConnectionFields: async () => ({}),
  missingCloudUsableCuratedMcpKeys: async () => new Set<string>(),
}));
// The hosted connections service itself, for real sign-in starts:
// every request it sends is recorded and goes nowhere.
jest.mock('@/lib/mcp-connections/outbound', () => ({
  validateUpstreamUrl: (url: string) => new URL(url),
  oauthFetch: async (url: string) => {
    signIn.outbound.push(String(url));
    throw new Error('offline');
  },
  fetchUpstreamStream: async (url: string) => {
    signIn.outbound.push(String(url));
    throw new Error('offline');
  },
}));
jest.mock('@/lib/cloud/cloud-service', () => ({}));
jest.mock('@/lib/cloud/cloud-errors', () => ({}));
jest.mock('@/lib/backend-api/config', () => ({
  LOCAL_BACKEND_API_BASE: '/api',
  resolveBackendApiBase: () => 'https://api.example/agent',
}));
jest.mock('@/lib/crypto/envelope-encryption', () => ({
  encryptSecret: (value: string, aad: string) => ({
    envelope: `sealed(${value.length}):${aad}`,
    keyVersion: 'k1',
  }),
  decryptSecret: () => 'verifier',
}));
// The setup editor's project access (CAN-6251): the admin administers Acme
// web; Acme mobile is the organization's but not theirs to change.
jest.mock('@/lib/capability-setup/prisma-store', () => ({
  createPrismaCapabilitySetupStore: () => ({
    projectAccess: async (userId: number, projectId: string) => {
      const known: Record<string, number> = {
        '00000000-0000-4000-8000-0000000000b1': 1,
        '00000000-0000-4000-8000-0000000000b2': 2,
      };
      const id = known[projectId];
      if (id === undefined || userId !== 10) return null;
      return {
        trackedWorkspaceId: id,
        projectExternalId: projectId,
        organization: {
          id: 1,
          externalId: '00000000-0000-4000-8000-0000000000a1',
        },
        canRead: true,
        canEdit: id === 1,
      };
    },
  }),
}));
jest.mock('@/lib/capability-setup/service', () => ({
  projectConnectorsInUse: async () => [
    {
      ref: { kind: 'connector', id: '00000000-0000-4000-8000-0000000000c1' },
      source: 'organization',
      limit: null,
    },
  ],
}));
jest.mock('@/lib/mcp-connections/tool-listing', () => ({
  listOrganizationUpstreamTools: async (
    _user: unknown,
    organizationId: number,
    id: string,
  ) => [
    { name: 'list_issues', title: `${organizationId}:${id}`, readOnly: true },
    { name: 'create_issue', readOnly: false },
  ],
}));
import { CORE_INTEGRATION_ORGANIZATION_CONNECTION_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  connectionsOnlyArchivedProjectUsed,
  connectOrganizationConnection,
  disconnectOrganizationConnection,
  listOrganizationConnectionTools,
  listOrganizationConnections,
  listSharedConnectionUses,
  reconnectOrganizationConnection,
  removeOrganizationConnection,
  setOrganizationConnectionProjects,
} from '../organization-connections';

beforeEach(reset);

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return (error as { code: string }).code;
  }
  throw new Error('not refused');
}

describe('the organization’s connections (CAN-6245)', () => {
  it('lists them for admins, with who connected each and where it is used', async () => {
    // A private project that switched the default off: admins can't see it
    // in their project list, so it is not named among the exclusions.
    world.projects.push({
      id: 9,
      externalId: '00000000-0000-4000-8000-0000000000a9',
      name: 'Private notes',
      state: 'ACTIVE',
      visibility: 'PRIVATE',
      purpose: 'PROJECT',
      capabilitySetup: {
        version: 1,
        added: [],
        removed: [],
        dismissedRecommendations: [],
        connectors: {
          added: [],
          removed: [{ kind: 'connector', id: LINEAR }],
          limits: {},
        },
      },
      capabilitySetupRevision: 1,
    });
    const listed = await listOrganizationConnections(ADMIN, ORG.externalId);
    expect(listed.connections).toEqual([
      expect.objectContaining({
        id: LINEAR,
        name: 'Acme Linear',
        serviceName: 'Linear',
        connectedBy: { name: 'Dana' },
        organizationDefault: true,
        // A default, switched off on Acme mobile.
        projects: [{ id: WEB, name: 'Acme web' }],
        excludedProjects: [{ id: MOBILE, name: 'Acme mobile' }],
      }),
      expect.objectContaining({
        id: GITHUB,
        name: 'GitHub',
        connectedBy: null,
        organizationDefault: false,
        projects: [{ id: WEB, name: 'Acme web' }],
        excludedProjects: [],
      }),
    ]);
  });

  it('refuses members and hides the organization from strangers', async () => {
    expect(
      await codeOf(() => listOrganizationConnections(MEMBER, ORG.externalId)),
    ).toBe('permissionDenied');
    expect(
      await codeOf(() => listOrganizationConnections(STRANGER, ORG.externalId)),
    ).toBe('notFound');
    expect(
      await codeOf(() =>
        disconnectOrganizationConnection(MEMBER, ORG.externalId, LINEAR),
      ),
    ).toBe('permissionDenied');
    expect(
      await codeOf(() =>
        removeOrganizationConnection(MEMBER, ORG.externalId, LINEAR),
      ),
    ).toBe('permissionDenied');
  });

  it('lists a connection’s tools for admins only, for its own organization', async () => {
    expect(
      await listOrganizationConnectionTools(ADMIN, ORG.externalId, LINEAR),
    ).toEqual({
      tools: [
        { name: 'list_issues', title: `${ORG.id}:${LINEAR}`, readOnly: true },
        { name: 'create_issue', readOnly: false },
      ],
    });
    expect(
      await codeOf(() =>
        listOrganizationConnectionTools(MEMBER, ORG.externalId, LINEAR),
      ),
    ).toBe('permissionDenied');
    expect(
      await codeOf(() =>
        listOrganizationConnectionTools(
          ADMIN,
          ORG.externalId,
          '00000000-0000-4000-8000-0000000000ff',
        ),
      ),
    ).toBe('notFound');
  });

  it('lists a connection’s tools to a member on a project that holds it, for an automation’s writes', async () => {
    expect(
      (
        await listOrganizationConnectionTools(
          MEMBER,
          ORG.externalId,
          LINEAR,
          WEB,
        )
      ).tools.map((tool) => tool.name),
    ).toEqual(['list_issues', 'create_issue']);
    // Not on the project, or a connection the project doesn't hold.
    expect(
      await codeOf(() =>
        listOrganizationConnectionTools(STRANGER, ORG.externalId, LINEAR, WEB),
      ),
    ).toBe('permissionDenied');
    expect(
      await codeOf(() =>
        listOrganizationConnectionTools(MEMBER, ORG.externalId, GITHUB, WEB),
      ),
    ).toBe('notFound');
  });

  it('disconnects one and keeps it listed', async () => {
    const connection = await disconnectOrganizationConnection(
      ADMIN,
      ORG.externalId,
      LINEAR,
    );
    expect(connection).toMatchObject({ id: LINEAR, status: 'disconnected' });
  });

  it('removes one from the defaults and every project, with new revisions', async () => {
    // A project with no setup of its own: it used the connection only as a
    // default, and a save checked before the removal must fail its revision
    // check rather than store a binding to it.
    world.projects.push({
      id: 3,
      externalId: '00000000-0000-4000-8000-0000000000b3',
      name: 'Acme docs',
      state: 'ACTIVE',
      capabilitySetup: null,
      capabilitySetupRevision: 2,
    });
    expect(
      await removeOrganizationConnection(ADMIN, ORG.externalId, LINEAR),
    ).toEqual({
      projects: [
        { id: WEB, name: 'Acme web' },
        { id: '00000000-0000-4000-8000-0000000000b3', name: 'Acme docs' },
      ],
    });
    expect(world.projects[2]).toMatchObject({
      capabilitySetup: null,
      capabilitySetupRevision: 3,
    });
    expect(world.connections.map((row) => row.externalId)).toEqual([GITHUB]);
    expect(world.defaults).toEqual({ connectorItems: [], revision: 2 });
    expect(
      world.projects
        .slice(0, 2)
        .map((project) => [
          (project.capabilitySetup as { connectors: unknown }).connectors,
          project.capabilitySetupRevision,
        ]),
    ).toEqual([
      [
        { added: [{ kind: 'connector', id: GITHUB }], removed: [], limits: {} },
        4,
      ],
      [{ added: [], removed: [], limits: {} }, 6],
    ]);
  });

  it('keeps an edit saved while a removal cleans up, and removes the connection from it', async () => {
    let raced = false;
    world.beforeProjectWrite = (id) => {
      if (id !== 1 || raced) return;
      raced = true;
      // Another admin adds GitHub's limit to Acme web just before the write.
      const project = world.projects[0];
      const setup = project.capabilitySetup as {
        connectors: { limits: Record<string, string[]> };
      };
      project.capabilitySetup = {
        ...setup,
        connectors: {
          ...setup.connectors,
          limits: { ...setup.connectors.limits, [GITHUB]: ['read_repo'] },
        },
      };
      project.capabilitySetupRevision += 1;
    };
    await removeOrganizationConnection(ADMIN, ORG.externalId, LINEAR);
    expect(raced).toBe(true);
    expect(world.projects[0]).toMatchObject({
      capabilitySetup: {
        connectors: {
          added: [{ kind: 'connector', id: GITHUB }],
          limits: { [GITHUB]: ['read_repo'] },
        },
      },
      capabilitySetupRevision: 5,
    });
  });

  it('retires the client registration a concurrent reconnect left, not the one it read first', async () => {
    world.connections[0].clientRegistrationId = 41;
    // A reconnect swaps in registration 42 (retiring 41) and commits while
    // the removal waits on the connection's lock.
    world.onLock = () => {
      world.connections[0].clientRegistrationId = 42;
      world.onLock = undefined;
    };
    await removeOrganizationConnection(ADMIN, ORG.externalId, LINEAR);
    expect(retired).toEqual([42]);
  });

  it('fences a first defaults save that checked a connection before its removal', async () => {
    // No defaults row yet: a first save would create one at revision 1,
    // expecting none. The removal takes revision 1 (and moves past it).
    world.defaults = null;
    await removeOrganizationConnection(ADMIN, ORG.externalId, GITHUB);
    expect(world.defaults).toEqual({ connectorItems: [], revision: 2 });
  });

  it('answers a cleanup that keeps losing races with a retry under the same key', async () => {
    world.beforeProjectWrite = (id) => {
      const project = world.projects.find((row) => row.id === id);
      if (project) project.capabilitySetupRevision += 1;
    };
    const failure = await removeOrganizationConnection(
      ADMIN,
      ORG.externalId,
      LINEAR,
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    expect(
      CORE_INTEGRATION_ORGANIZATION_CONNECTION_INSTRUCTION_DEFINITIONS[
        'core.integration.sharedConnection.remove'
      ].error.safeParse((failure as { payload: unknown }).payload).success,
    ).toBe(true);
  });

  it('names the new connection a connect started, so the page can offer its projects once it is connected', async () => {
    const result = await connectOrganizationConnection({
      user: { id: ADMIN },
      brand: { id: 'canopy', displayName: 'Canopy' },
      organizationId: ORG.externalId,
      serverKey: 'notion',
    });
    expect(result).toEqual({
      authorizationUrl: 'https://linear.app/oauth',
      signInPath: '/api/mcp-connections/authorize?state=s',
      connectionId: '00000000-0000-4000-8000-0000000000c9',
    });
  });

  it('refuses Slack and custom servers as organization connections', async () => {
    const start = (serverKey: string) => () =>
      connectOrganizationConnection({
        user: { id: ADMIN },
        brand: { id: 'canopy', displayName: 'Canopy' },
        organizationId: ORG.externalId,
        serverKey,
      });
    expect(await codeOf(start('slack'))).toBe('serverUnavailable');
    expect(
      await codeOf(start('custom:00000000-0000-4000-8000-000000000001')),
    ).toBe('serverUnavailable');
  });
});

describe('setting where a connection is used, in one transaction', () => {
  const PRIVATE = '00000000-0000-4000-8000-0000000000b9';
  const connectorsOf = (externalId: string): unknown =>
    (
      world.projects.find((project) => project.externalId === externalId)
        ?.capabilitySetup as { connectors?: unknown } | undefined
    )?.connectors;
  const addPrivateProject = (): void => {
    world.projects.push({
      id: 9,
      externalId: PRIVATE,
      name: 'Private notes',
      state: 'ACTIVE',
      visibility: 'PRIVATE',
      purpose: 'PROJECT',
      capabilitySetup: null,
      capabilitySetupRevision: 1,
    });
  };

  it('makes it a default while every project it didn’t change keeps its use, private ones included', async () => {
    addPrivateProject();
    // A tool limit Acme mobile kept for GitHub while not using it stays.
    const mobile = world.projects.find(
      (project) => project.externalId === MOBILE,
    );
    const mobileSetup = mobile?.capabilitySetup as {
      connectors: { limits: Record<string, string[]> };
    };
    mobileSetup.connectors.limits = { [GITHUB]: ['search'] };
    const connection = await setOrganizationConnectionProjects(
      ADMIN,
      ORG.externalId,
      GITHUB,
      { everyProject: true, expectedEveryProject: false, changes: [] },
    );
    expect(connection).toMatchObject({
      organizationDefault: true,
      projects: [{ id: WEB, name: 'Acme web' }],
    });
    expect(world.defaults?.connectorItems).toEqual([
      { kind: 'connector', id: LINEAR },
      { kind: 'connector', id: GITHUB },
    ]);
    // Neither used it, so each is switched off rather than given it.
    expect(connectorsOf(MOBILE)).toMatchObject({
      removed: [
        { kind: 'connector', id: LINEAR },
        { kind: 'connector', id: GITHUB },
      ],
    });
    expect(connectorsOf(PRIVATE)).toMatchObject({
      removed: [{ kind: 'connector', id: GITHUB }],
    });
    expect(connectorsOf(MOBILE)).toMatchObject({
      limits: { [GITHUB]: ['search'] },
    });
  });

  it('stops being a default, applying the changed projects and keeping the rest', async () => {
    // A private project that only inherited the default: admins can't see
    // it to choose, so it doesn't keep it, but its own tool limit stays.
    addPrivateProject();
    const privateProject = world.projects.find(
      (project) => project.externalId === PRIVATE,
    );
    if (privateProject)
      privateProject.capabilitySetup = {
        version: 1,
        added: [],
        removed: [],
        dismissedRecommendations: [],
        connectors: {
          added: [],
          removed: [],
          limits: { [LINEAR]: ['search'] },
        },
      };
    const connection = await setOrganizationConnectionProjects(
      ADMIN,
      ORG.externalId,
      LINEAR,
      {
        everyProject: false,
        expectedEveryProject: true,
        changes: [{ projectId: MOBILE, use: true, using: false }],
      },
    );
    expect(connection.organizationDefault).toBe(false);
    expect(connection.projects.map((project) => project.id).sort()).toEqual(
      [WEB, MOBILE].sort(),
    );
    expect(connection.projects.map((project) => project.id)).not.toContain(
      PRIVATE,
    );
    expect(connectorsOf(PRIVATE)).toEqual({
      added: [],
      removed: [],
      limits: { [LINEAR]: ['search'] },
    });
    // Web used it through the default: it now holds it, with its limit.
    expect(connectorsOf(WEB)).toMatchObject({
      added: [
        { kind: 'connector', id: GITHUB },
        { kind: 'connector', id: LINEAR },
      ],
      limits: { [LINEAR]: ['list_issues'] },
    });
  });

  it('never binds an archived project that only inherited the default', async () => {
    world.projects.push({
      id: 8,
      externalId: '00000000-0000-4000-8000-0000000000b8',
      name: 'Old service',
      state: 'ARCHIVED',
      visibility: 'ORGANIZATION',
      purpose: 'PROJECT',
      capabilitySetup: null,
      capabilitySetupRevision: 1,
    });
    await setOrganizationConnectionProjects(ADMIN, ORG.externalId, LINEAR, {
      everyProject: false,
      expectedEveryProject: true,
      changes: [],
    });
    // Restored later, it doesn't have it.
    expect(
      connectorsOf('00000000-0000-4000-8000-0000000000b8'),
    ).toBeUndefined();
  });

  it('keeps a switch-off a project stored while it adds the connection itself', async () => {
    const mobile = world.projects.find(
      (project) => project.externalId === MOBILE,
    );
    if (mobile)
      mobile.capabilitySetup = {
        version: 1,
        added: [],
        removed: [],
        dismissedRecommendations: [],
        connectors: {
          added: [{ kind: 'connector', id: LINEAR }],
          removed: [{ kind: 'connector', id: LINEAR }],
          limits: {},
        },
      };
    await setOrganizationConnectionProjects(ADMIN, ORG.externalId, LINEAR, {
      everyProject: true,
      expectedEveryProject: true,
      changes: [{ projectId: WEB, use: false, using: true }],
    });
    expect(connectorsOf(MOBILE)).toMatchObject({
      added: [{ kind: 'connector', id: LINEAR }],
      removed: [{ kind: 'connector', id: LINEAR }],
    });
  });

  it('refuses, writing nothing, when the default or a changed project moved since it was read', async () => {
    const before = JSON.stringify(world.projects);
    const refused = (
      input: Parameters<typeof setOrganizationConnectionProjects>[3],
    ) =>
      codeOf(() =>
        setOrganizationConnectionProjects(ADMIN, ORG.externalId, LINEAR, input),
      );
    // Read as not a default; it is one.
    expect(
      await refused({
        everyProject: true,
        expectedEveryProject: false,
        changes: [],
      }),
    ).toBe('changed');
    // Read Acme web as not using it; it does.
    expect(
      await refused({
        everyProject: true,
        expectedEveryProject: true,
        changes: [{ projectId: WEB, use: false, using: false }],
      }),
    ).toBe('changed');
    expect(JSON.stringify(world.projects)).toBe(before);
  });

  it('never changes a project an admin can’t see, and refuses members', async () => {
    addPrivateProject();
    expect(
      await codeOf(() =>
        setOrganizationConnectionProjects(ADMIN, ORG.externalId, GITHUB, {
          everyProject: false,
          expectedEveryProject: false,
          changes: [{ projectId: PRIVATE, use: true, using: false }],
        }),
      ),
    ).toBe('notFound');
    expect(
      await codeOf(() =>
        setOrganizationConnectionProjects(MEMBER, ORG.externalId, GITHUB, {
          everyProject: true,
          expectedEveryProject: false,
          changes: [],
        }),
      ),
    ).toBe('permissionDenied');
  });
});

it('hides retired Slack rows and refuses their old routes and tool listings', async () => {
  const { getOrganizationProxyConnection, getOrganizationProxyConnectionById } =
    jest.requireActual<typeof import('@/lib/mcp-connections/service')>(
      '@/lib/mcp-connections/service',
    );
  const existing = world.connections[0];
  if (!existing) throw new Error('missing connection fixture');
  Object.assign(existing, {
    serverKey: 'slack',
    identityKind: 'BOT',
    routeId: 'old-slack',
  });

  const { connections } = await listOrganizationConnections(
    ADMIN,
    ORG.externalId,
  );
  expect(connections.map(({ id }) => id)).not.toContain(existing.externalId);
  await expect(
    reconnectOrganizationConnection({
      user: { id: ADMIN },
      brand: { id: 'canopy', displayName: 'Canopy' },
      organizationId: ORG.externalId,
      connectionId: existing.externalId,
    }),
  ).rejects.toMatchObject({ code: 'notFound' });
  await expect(
    getOrganizationProxyConnection('old-slack', 'canopy'),
  ).resolves.toEqual({
    ok: false,
    reason: 'not_found',
  });
  await expect(
    getOrganizationProxyConnectionById(ORG.id, existing.externalId),
  ).resolves.toBeNull();
});

it('starts personal Slack discovery and refuses organization Slack before discovery', async () => {
  const { startConnection } = jest.requireActual<
    typeof import('@/lib/mcp-connections/service')
  >('@/lib/mcp-connections/service');
  const slack = {
    user: { id: ADMIN },
    brand: { id: 'canopy', displayName: 'Canopy' },
    serverKey: 'slack',
  };
  await expect(
    startConnection({ ...slack, owner: { organizationId: ORG.id } }),
  ).rejects.toMatchObject({ code: 'server_not_found' });
  expect(signIn.outbound).toEqual([]);
  await startConnection(slack).catch(() => null);
  expect(signIn.outbound[0]).toMatch(/^https:\/\/mcp\.slack\.com\//);
});

describe('clean endings (CAN-6253)', () => {
  const service = (): typeof import('@/lib/mcp-connections/service') =>
    jest.requireActual('@/lib/mcp-connections/service');
  const BRAND = { id: 'canopy', displayName: 'Canopy' };
  const archive = (externalId: string) => {
    const project = world.projects.find((row) => row.externalId === externalId);
    if (project) project.state = 'ARCHIVED';
    return project?.id ?? 0;
  };

  it('offers an admin who archived a project the connections no active project uses now', async () => {
    // Acme web holds Linear (a default Acme mobile switched off) and GitHub.
    const web = archive(WEB);
    expect(
      await connectionsOnlyArchivedProjectUsed(db as never, ADMIN, ORG.id, web),
    ).toEqual([
      { id: LINEAR, name: 'Acme Linear' },
      { id: GITHUB, name: 'GitHub' },
    ]);
    // A plain member can't disconnect them, so is offered nothing.
    expect(
      await connectionsOnlyArchivedProjectUsed(
        db as never,
        MEMBER,
        ORG.id,
        web,
      ),
    ).toEqual([]);
  });

  it('never offers a connection another active project still uses, or one already disconnected', async () => {
    const mobile = world.projects.find((row) => row.externalId === MOBILE);
    if (mobile)
      mobile.capabilitySetup = {
        version: 1,
        added: [],
        removed: [],
        dismissedRecommendations: [],
        connectors: {
          added: [{ kind: 'connector', id: GITHUB }],
          removed: [],
          limits: {},
        },
      };
    const linear = world.connections.find((row) => row.externalId === LINEAR);
    if (linear) linear.status = 'DISCONNECTED';
    expect(
      await connectionsOnlyArchivedProjectUsed(
        db as never,
        ADMIN,
        ORG.id,
        archive(WEB),
      ),
    ).toEqual([]);
  });

  it('refuses a reconnect whose admin was demoted after the first check, before the connection is rewritten', async () => {
    // A reconnect of a bearer-token connection checks the role, then rewrites
    // the row; the admin is demoted in between.
    world.heldRole = 'MEMBER';
    expect(
      await codeOf(() =>
        service().startConnection({
          user: { id: ADMIN },
          brand: BRAND,
          serverKey: 'linear',
          bearerToken: 'lin_api_0123456789abcdef',
          owner: { organizationId: ORG.id },
        }),
      ),
    ).toBe('organization_admin_required');
    expect(signIn.rows).toEqual([]);
    // Still an admin, the same start is written (what it answers after the
    // write isn't the point here).
    world.heldRole = 'ADMIN';
    await service()
      .startConnection({
        user: { id: ADMIN },
        brand: BRAND,
        serverKey: 'linear',
        bearerToken: 'lin_api_0123456789abcdef',
        owner: { organizationId: ORG.id },
      })
      .catch(() => null);
    expect(signIn.rows).toEqual([
      expect.objectContaining({
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: ORG.id,
        status: 'CONNECTED',
      }),
    ]);
  });
});

describe('sharing an admin’s own connector with a project (CAN-6251)', () => {
  const NEW = '00000000-0000-4000-8000-0000000000c9';
  const share = (projectId: string) => () =>
    connectOrganizationConnection({
      user: { id: ADMIN },
      brand: { id: 'canopy', displayName: 'Canopy' },
      organizationId: ORG.externalId,
      serverKey: 'notion',
      projectId,
    });

  it('offers an admin their own connectors the organization can hold, one per service, and never their sign-in', async () => {
    const listed = await listOrganizationConnections(
      ADMIN,
      ORG.externalId,
      undefined,
      'canopy',
    );
    expect(listed.catalog?.map((entry) => entry.serverKey)).not.toContain(
      'slack',
    );
    // Sentry has several endpoints, which the share cannot choose between.
    // Sorted by the name shown, the label when there is one.
    expect(listed.yours).toEqual([
      { serverKey: 'linear', name: 'My Linear' },
      { serverKey: 'notion', name: 'Notion' },
    ]);
  });

  it('starts a fresh sign-in as the organization and adds the new connection to the project at once', async () => {
    const result = await share(WEB)();
    expect(result).toMatchObject({
      signInPath: '/api/mcp-connections/authorize?state=s',
      connectionId: NEW,
    });
    // The organization's own sign-in, never a copy of the admin's.
    expect(started).toEqual([
      expect.objectContaining({
        serverKey: 'notion',
        owner: { organizationId: ORG.id },
      }),
    ]);
    const web = world.projects.find((project) => project.id === 1);
    expect(web?.capabilitySetupRevision).toBe(4);
    expect(web?.capabilitySetup).toMatchObject({
      connectors: {
        added: [
          { kind: 'connector', id: GITHUB },
          { kind: 'connector', id: NEW },
        ],
        limits: { [LINEAR]: ['list_issues'] },
      },
    });
  });

  it('takes the new connection away again when it can’t be added to the project', async () => {
    // Editors keep saving over the project while the share adds to it.
    let interfering = 5;
    world.beforeProjectWrite = (id) => {
      const project = world.projects.find((row) => row.id === id);
      if (project && interfering > 0) {
        interfering -= 1;
        project.capabilitySetupRevision += 1;
      }
    };
    await expect(share(WEB)()).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    expect(world.connections.map((row) => row.externalId)).toEqual([
      LINEAR,
      GITHUB,
    ]);
  });

  it('refuses a project the admin can’t change, or that isn’t active, before anything is created', async () => {
    expect(await codeOf(share('00000000-0000-4000-8000-0000000000ff'))).toBe(
      'notFound',
    );
    expect(await codeOf(share(MOBILE))).toBe('permissionDenied');
    const web = world.projects.find((project) => project.id === 1);
    if (web) web.state = 'DELETED';
    expect(await codeOf(share(WEB))).toBe('notFound');
    expect(started).toEqual([]);
  });

  it('never writes back a connection removed while the share adds it', async () => {
    world.beforeProjectWrite = (id) => {
      const project = world.projects.find((row) => row.id === id);
      // The admin deletes the new connection between the read and the write.
      world.connections = world.connections.filter(
        (row) => row.externalId !== NEW,
      );
      if (project) project.capabilitySetupRevision += 1;
      world.beforeProjectWrite = undefined;
    };
    expect(await codeOf(share(WEB))).toBe('notFound');
    expect(JSON.stringify(world.projects)).not.toContain(NEW);
  });
});

describe('the usage list (CAN-6249)', () => {
  const PRIYA = {
    id: ADMIN,
    externalId: '00000000-0000-4000-8000-0000000000d1',
    name: 'Priya',
  };
  const SAM = {
    id: MEMBER,
    externalId: '00000000-0000-4000-8000-0000000000d2',
    name: 'Sam',
  };
  const events = [1, 2, 3, 4, 5].map((n) => ({
    id: BigInt(n),
    organizationId: ORG.id,
    createdAt: new Date(Date.UTC(2026, 10, 17, 0, n)),
    connectionId: n % 2 === 0 ? 2 : 1,
    connectionName: n % 2 === 0 ? 'GitHub' : 'Acme Linear',
    userId: n <= 3 ? ADMIN : MEMBER,
    trackedWorkspaceId: n === 5 ? null : 1,
    projectName: n === 5 ? null : 'Acme web',
    chatId: n === 5 ? null : `chat-${n}`,
    runKind: 'attended',
    method: 'tools/call',
    tool: 'list_issues',
    outcome: n === 4 ? 'REFUSED' : 'ALLOWED',
    reason: n === 4 ? 'toolLimited' : null,
  }));
  type Where = {
    organizationId?: number;
    connectionId?: number;
    trackedWorkspaceId?: number;
    userId?: number;
    id?: { lt: bigint };
    externalId?: string;
    user?: { externalId: string };
  };
  const people = [PRIYA, SAM];
  const usageDb = {
    ...db,
    organizationUser: {
      ...db.organizationUser,
      findFirst: async ({ where }: { where: Where }) => {
        const person = people.find(
          (entry) => entry.externalId === where.user?.externalId,
        );
        return person ? { userId: person.id } : null;
      },
      findMany: async () =>
        people.map((person) => ({
          user: { externalId: person.externalId, name: person.name },
        })),
    },
    trackedWorkspace: {
      ...db.trackedWorkspace,
      findFirst: async ({ where }: { where: Where }) =>
        world.projects.find((row) => row.externalId === where.externalId) ??
        null,
      findMany: async () =>
        world.projects.map((row) => ({
          externalId: row.externalId,
          name: row.name,
        })),
    },
    mcpConnection: {
      ...db.mcpConnection,
      findMany: async () =>
        world.connections.map((row) => ({
          externalId: row.externalId,
          label: row.label,
          displayName: row.displayName,
        })),
    },
    sharedConnectionUsageEvent: {
      findMany: async ({ where, take }: { where: Where; take: number }) =>
        events
          .filter(
            (row) =>
              row.organizationId === where.organizationId &&
              (where.connectionId === undefined ||
                row.connectionId === where.connectionId) &&
              (where.trackedWorkspaceId === undefined ||
                row.trackedWorkspaceId === where.trackedWorkspaceId) &&
              (where.userId === undefined || row.userId === where.userId) &&
              (where.id === undefined || row.id < where.id.lt),
          )
          .sort((left, right) => Number(right.id - left.id))
          .slice(0, take)
          .map((row) => ({
            ...row,
            connection:
              world.connections.find(
                (entry) => entry.id === row.connectionId,
              ) ?? null,
            user: people.find((person) => person.id === row.userId) ?? null,
            trackedWorkspace:
              world.projects.find(
                (entry) => entry.id === row.trackedWorkspaceId,
              ) ?? null,
          })),
    },
  } as unknown as Parameters<typeof listSharedConnectionUses>[2];

  const list = (
    userId: number,
    input: Omit<
      Parameters<typeof listSharedConnectionUses>[1],
      'organizationId'
    > = {},
  ) =>
    listSharedConnectionUses(
      userId,
      { organizationId: ORG.externalId, ...input },
      usageDb,
    );

  it('pages newest first, with who, where and what, for admins only', async () => {
    const first = await list(ADMIN, { limit: 2 });
    expect(first.uses.map((use) => use.id)).toEqual(['5', '4']);
    expect(first.uses[1]).toMatchObject({
      connection: { id: GITHUB, name: 'GitHub' },
      person: { id: SAM.externalId, name: 'Sam' },
      project: { id: WEB, name: 'Acme web' },
      outcome: 'refused',
      reason: 'toolLimited',
    });
    // A use without a valid claim has no project.
    expect(first.uses[0]?.project).toBeNull();
    expect(first.nextCursor).toBe('4');
    const rest = await list(ADMIN, { limit: 5, cursor: '4' });
    expect(rest.uses.map((use) => use.id)).toEqual(['3', '2', '1']);
    expect(rest.nextCursor).toBeNull();
    expect(first.filters.people.map((person) => person.name)).toEqual([
      'Priya',
      'Sam',
    ]);
    expect(await codeOf(() => list(MEMBER))).toBe('permissionDenied');
  });

  it('filters by connection, project and person; a foreign one matches nothing', async () => {
    expect(
      (await list(ADMIN, { connectionId: LINEAR })).uses.map((use) => use.id),
    ).toEqual(['5', '3', '1']);
    expect(
      (await list(ADMIN, { personId: SAM.externalId })).uses.map(
        (use) => use.id,
      ),
    ).toEqual(['5', '4']);
    expect(
      (
        await list(ADMIN, { projectId: WEB, personId: PRIYA.externalId })
      ).uses.map((use) => use.id),
    ).toEqual(['3', '2', '1']);
    expect(
      (
        await list(ADMIN, {
          connectionId: '00000000-0000-4000-8000-0000000000ff',
        })
      ).uses,
    ).toEqual([]);
  });
});
