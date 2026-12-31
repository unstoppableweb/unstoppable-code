import {
  CAPABILITY_SETUP_ITEM_LIMIT,
  CORE_INTEGRATION_ORGANIZATION_CONNECTION_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  connectionsOnlyArchivedProjectUsed,
  connectOrganizationConnection,
  disconnectOrganizationConnection,
  listOrganizationConnections,
  listOrganizationConnectionTools,
  listSharedConnectionUses,
  reconnectOrganizationConnection,
  removeOrganizationConnection,
  setOrganizationConnectionProjects,
} from '../organization-connections';

type Row = Record<string, unknown>;
interface Query {
  readonly where?: Row;
  readonly take?: number;
  readonly orderBy?: unknown;
}

const uuid = (tail: string) =>
  `00000000-0000-4000-8000-${tail.padStart(12, '0')}`;
const ORG = uuid('a1');
const ADMIN = 10;
const MEMBER = 11;
const STRANGER = 12;
const LINEAR = uuid('c1');
const GITHUB = uuid('c2');
const FOREIGN = uuid('c3');
const RETIRED_SLACK = uuid('c4');
const NEW = uuid('c9');
const WEB = uuid('b1');
const MOBILE = uuid('b2');
const PRIVATE = uuid('b9');
const ref = (id: string) => ({ kind: 'connector', id });

const world: {
  heldRole: string;
  onLock: () => void;
  beforeProjectWrite: (id: unknown) => void;
  retired: unknown[];
  started: unknown[];
  outbound: string[];
} = {
  heldRole: 'ADMIN',
  onLock: () => {},
  beforeProjectWrite: () => {},
  retired: [],
  started: [],
  outbound: [],
};
let tables: Record<
  'connections' | 'defaults' | 'projects' | 'people' | 'uses',
  Row[]
>;

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, wanted]) => {
    const value = row[key];
    if (wanted === undefined) return true;
    if (wanted === null || typeof wanted !== 'object')
      return (value ?? null) === wanted;
    const test: Row = { ...wanted };
    if (Array.isArray(test.in)) return test.in.includes(value);
    if ('not' in test) return value !== test.not;
    if (typeof test.lt === 'bigint') return Number(value) < Number(test.lt);
    return matches(key in row ? Object(value) : row, test);
  });
}

function assign(row: Row, data: Row): Row {
  for (const [key, value] of Object.entries(data))
    row[key] = Object(value).increment ? Number(row[key]) + 1 : value;
  return row;
}

function table(name: keyof typeof tables) {
  const find = async ({ where }: Query) => {
    const row = tables[name].find((entry) => matches(entry, where));
    return row ? { ...row } : null;
  };
  return {
    findFirst: find,
    findUnique: find,
    findUniqueOrThrow: async (query: Query) => {
      const row = await find(query);
      if (!row) throw new Error(`no row in ${name}`);
      return row;
    },
    findMany: async ({ where, take }: Query) => {
      const rows = tables[name].filter((row) => matches(row, where));
      return (name === 'uses' ? rows.reverse() : rows).slice(0, take);
    },
    create: async ({ data }: { data: Row }) => {
      const row = { id: 100, externalId: uuid('e1'), userId: null, ...data };
      tables[name].push(row);
      return row;
    },
    createMany: async ({ data }: { data: Row[] }) => {
      if (tables[name].length === 0) tables[name].push(...data);
    },
    updateMany: async ({ where, data }: Query & { data: Row }) => {
      if (name === 'projects') world.beforeProjectWrite(where?.id);
      const rows = tables[name].filter((row) => matches(row, where));
      for (const row of rows) assign(row, data);
      return { count: rows.length };
    },
    delete: async (query: Query) => {
      const removed = await find(query);
      tables[name] = tables[name].filter((row) => !matches(row, query.where));
      return removed;
    },
  };
}

const mockDb = {
  organization: {
    findFirst: async ({ where }: Query) => {
      const row = { id: 1, externalId: ORG, deletedAt: null };
      return matches(row, where) ? row : null;
    },
  },
  organizationUser: table('people'),
  mcpConnection: table('connections'),
  organizationCapabilityDefaults: table('defaults'),
  trackedWorkspace: table('projects'),
  sharedConnectionUsageEvent: table('uses'),
  mcpOAuthPendingFlow: { deleteMany: async () => ({ count: 0 }) },
  brand: { findUnique: async () => ({ id: 3, key: 'canopy' }) },
  $queryRaw: async () => [{ role: world.heldRole }],
  $executeRaw: async () => world.onLock(),
  $transaction: async (run: (tx: unknown) => Promise<unknown>) => {
    const before = structuredClone(tables);
    try {
      return await run(mockDb);
    } catch (error) {
      tables = before;
      throw error;
    }
  },
};
const mockWorld = world;

jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => ({
  get prisma() {
    return mockDb;
  },
}));
jest.mock('@/lib/mcp-connections/service', () => ({
  startConnection: async (input: { serverKey: string }) => {
    mockWorld.started.push(input);
    tables.connections.push(
      connection(3, NEW, input.serverKey, { status: 'PENDING' }),
    );
    return {
      authorizationUrl: 'https://notion.example/oauth',
      signInPath: '/authorize?state=s',
      pendingOrganizationConnectionId: NEW,
    };
  },
  disconnectConnectionRow: async (tx: typeof mockDb, { id }: { id: unknown }) =>
    tx.mcpConnection.updateMany({
      where: { id },
      data: { status: 'DISCONNECTED' },
    }),
  deleteUnreferencedPrivateRegistration: async (_tx: unknown, id: unknown) =>
    mockWorld.retired.push(id),
  lockOrganizationConnection: async () => mockWorld.onLock(),
}));
jest.mock('@/lib/shared-connections/use-policy', () => ({
  canUseProjectSharedConnections: async (userId: number, externalId: string) =>
    userId === MEMBER
      ? {
          ok: true,
          project: {
            externalId,
            organizationId: 1,
            organizationExternalId: externalId === WEB ? ORG : uuid('a2'),
          },
        }
      : { ok: false, reason: 'notOnProject' },
}));
jest.mock('@/lib/curated-mcp/catalog-service', () => ({
  listActiveCuratedServers: async () => [
    { key: 'linear', name: 'Linear', url: 'https://mcp.linear.app/mcp' },
    { key: 'notion', name: 'Notion' },
    { key: 'slack', name: 'Slack', url: 'https://mcp.slack.com/mcp' },
    {
      key: 'sentry',
      name: 'Sentry',
      urlOptions: [{ url: 'us' }, { url: 'eu' }],
    },
  ],
  getCuratedMcpConnectionFields: async () => ({}),
  missingCloudUsableCuratedMcpKeys: async () => new Set(),
}));
jest.mock('@/lib/mcp-connections/outbound', () => {
  const offline = async (url: string) => {
    mockWorld.outbound.push(String(url));
    throw new Error('offline');
  };
  return {
    validateUpstreamUrl: (url: string) => new URL(url),
    oauthFetch: offline,
    fetchUpstreamStream: offline,
  };
});
jest.mock('@/lib/cloud/cloud-service', () => ({}));
jest.mock('@/lib/cloud/cloud-errors', () => ({}));
jest.mock('@/lib/backend-api/config', () => ({
  LOCAL_BACKEND_API_BASE: '/api',
  resolveBackendApiBase: () => 'https://api.example/agent',
}));
jest.mock('@/lib/crypto/envelope-encryption', () => ({
  encryptSecret: () => ({ envelope: 'sealed', keyVersion: 'k1' }),
}));
jest.mock('@/lib/capability-setup/prisma-store', () => ({
  createPrismaCapabilitySetupStore: () => ({
    projectAccess: async (_userId: number, externalId: string) => {
      const project = tables.projects.find(
        (row) => row.externalId === externalId,
      );
      return project
        ? {
            trackedWorkspaceId: project.id,
            organization: { id: project.ownerOrganizationId },
            canEdit: externalId !== MOBILE,
          }
        : null;
    },
  }),
}));
jest.mock('@/lib/capability-setup/service', () => ({
  projectConnectorsInUse: async () => [{ ref: ref(LINEAR) }],
}));
jest.mock('@/lib/mcp-connections/tool-listing', () => ({
  listOrganizationUpstreamTools: async () => [
    { name: 'list_issues', title: 'List', description: 'All', readOnly: true },
    { name: 'create_issue', inputSchema: {} },
  ],
}));

const realService = () =>
  jest.requireActual<typeof import('@/lib/mcp-connections/service')>(
    '@/lib/mcp-connections/service',
  );

function connection(
  id: number,
  externalId: string,
  serverKey: string,
  overrides: Row = {},
): Row {
  return {
    id,
    externalId,
    serverKey,
    ownerType: 'ORGANIZATION',
    ownerOrganizationId: 1,
    kind: 'CURATED',
    enabled: true,
    configId: `org-${id}`,
    displayName: serverKey,
    label: null,
    identityKind: 'USER',
    status: 'CONNECTED',
    connectedAt: null,
    clientRegistrationId: null,
    connectedByUser: null,
    ...overrides,
  };
}

const setup = (added: string[], removed: string[], limits: Row = {}) => ({
  version: 1,
  added: [],
  removed: [],
  dismissedRecommendations: [],
  connectors: { added: added.map(ref), removed: removed.map(ref), limits },
});

const project = (
  id: number,
  externalId: string,
  name: string,
  capabilitySetup: unknown,
  overrides: Row = {},
): Row => ({
  id,
  externalId,
  name,
  capabilitySetup,
  capabilitySetupRevision: 1,
  ownerType: 'ORGANIZATION',
  ownerOrganizationId: 1,
  state: 'ACTIVE',
  archivedAt: null,
  visibility: 'ORGANIZATION',
  purpose: 'PROJECT',
  ...overrides,
});

const stored = (externalId: string): Row => {
  const row = tables.projects.find((entry) => entry.externalId === externalId);
  if (!row) throw new Error('no such project');
  return row;
};
const connectorsOf = (externalId: string) =>
  Object(stored(externalId).capabilitySetup).connectors;
const heldConnections = () =>
  tables.connections
    .filter((row) => row.ownerOrganizationId === 1)
    .map((row) => row.externalId);

const as = (userId: number) => ({
  user: { id: userId },
  brand: { id: 'canopy', displayName: 'Canopy' },
  organizationId: ORG,
});
const connect = (serverKey: string, projectId?: string, userId = ADMIN) =>
  connectOrganizationConnection({
    ...as(userId),
    serverKey,
    ...(projectId === undefined ? {} : { projectId }),
  });
type Projects = Parameters<typeof setOrganizationConnectionProjects>[3];
const setProjects = (id: string, input: Projects, userId = ADMIN) =>
  setOrganizationConnectionProjects(userId, ORG, id, input);
const NO_CHANGE = {
  everyProject: false,
  expectedEveryProject: false,
  changes: [],
};

beforeEach(() => {
  Object.assign(world, {
    heldRole: 'ADMIN',
    onLock: () => {},
    beforeProjectWrite: () => {},
    retired: [],
    started: [],
    outbound: [],
  });
  const own = (id: number, serverKey: string, overrides: Row = {}) =>
    connection(id, uuid(`f${id}`), serverKey, {
      ownerType: 'USER',
      ownerOrganizationId: null,
      userId: ADMIN,
      ...overrides,
    });
  tables = {
    connections: [
      connection(1, LINEAR, 'linear', {
        displayName: 'Linear',
        label: 'Acme Linear',
        connectedAt: new Date('2026-11-01T00:00:00Z'),
        connectedByUser: { name: 'Dana' },
      }),
      connection(2, GITHUB, 'github', { displayName: 'GitHub' }),
      connection(4, FOREIGN, 'linear', { ownerOrganizationId: 2 }),
      connection(5, RETIRED_SLACK, 'slack', {
        identityKind: 'BOT',
        routeId: 'old-slack',
      }),
      own(20, 'sentry'),
      own(21, 'slack'),
      own(22, 'notion', { displayName: 'Notion' }),
      own(23, 'notion', { label: 'Second' }),
      own(24, 'linear', { label: 'My Linear' }),
      own(25, 'linear', { label: 'Someone else’s', userId: MEMBER }),
    ],
    defaults: [
      { organizationId: 1, connectorItems: [ref(LINEAR)], revision: 1 },
    ],
    projects: [
      project(
        1,
        WEB,
        'Acme web',
        setup([GITHUB], [], { [LINEAR]: ['list_issues'] }),
      ),
      project(2, MOBILE, 'Acme mobile', setup([], [LINEAR])),
    ],
    people: [
      {
        organizationId: 1,
        userId: ADMIN,
        role: 'ADMIN',
        user: { externalId: uuid('d1'), name: 'Priya' },
      },
      {
        organizationId: 1,
        userId: MEMBER,
        role: 'MEMBER',
        user: { externalId: uuid('d2'), name: 'Sam' },
      },
    ],
    uses: [],
  };
});

describe('who manages the organization’s connections', () => {
  const OPERATIONS: Record<
    string,
    (userId: number, id: string) => Promise<unknown>
  > = {
    list: (userId) => listOrganizationConnections(userId, ORG),
    'usage list': (userId) =>
      listSharedConnectionUses(userId, { organizationId: ORG }),
    connect: (userId) => connect('notion', undefined, userId),
    tools: (userId, id) => listOrganizationConnectionTools(userId, ORG, id),
    disconnect: (userId, id) =>
      disconnectOrganizationConnection(userId, ORG, id),
    remove: (userId, id) => removeOrganizationConnection(userId, ORG, id),
    reconnect: (userId, id) =>
      reconnectOrganizationConnection({ ...as(userId), connectionId: id }),
    'set projects': (userId, id) => setProjects(id, NO_CHANGE, userId),
  };

  it.each(Object.keys(OPERATIONS))(
    'refuses %s to members, hides the organization from strangers, and never reaches another organization’s or a retired Slack connection',
    async (name) => {
      const run = OPERATIONS[name];
      const before = structuredClone(tables);
      const denied = { code: 'permissionDenied' };
      const hidden = { code: 'notFound' };
      await expect(run(MEMBER, LINEAR)).rejects.toMatchObject(denied);
      await expect(run(STRANGER, LINEAR)).rejects.toMatchObject(hidden);
      if (run.length > 1)
        for (const id of [uuid('ff'), 'not-an-id', FOREIGN, RETIRED_SLACK])
          await expect(run(ADMIN, id)).rejects.toMatchObject(hidden);
      expect(tables).toEqual(before);
      expect(world.started).toEqual([]);
    },
  );

  it('refuses a reconnect or a project change by an admin demoted after the first check', async () => {
    tables.connections = [connection(1, LINEAR, 'linear')];
    const start = () =>
      realService().startConnection({
        ...as(ADMIN),
        serverKey: 'linear',
        bearerToken: 'lin_api_0123456789abcdef',
        owner: { organizationId: 1 },
      });
    world.heldRole = 'MEMBER';
    await expect(setProjects(LINEAR, NO_CHANGE)).rejects.toMatchObject({
      code: 'permissionDenied',
    });
    await expect(start()).rejects.toMatchObject({
      code: 'organization_admin_required',
    });
    expect(tables.connections).toHaveLength(1);
    world.heldRole = 'ADMIN';
    await start();
    expect(tables.connections[1]).toMatchObject({
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: 1,
      status: 'CONNECTED',
    });
  });

  it('keeps Slack personal: old organization routes are dead and only a personal sign-in starts', async () => {
    const service = realService();
    expect(
      await service.getOrganizationProxyConnection('old-slack', 'canopy'),
    ).toEqual({ ok: false, reason: 'not_found' });
    expect(
      await service.getOrganizationProxyConnectionById(1, RETIRED_SLACK),
    ).toBeNull();
    const slack = { ...as(ADMIN), serverKey: 'slack' };
    await expect(
      service.startConnection({ ...slack, owner: { organizationId: 1 } }),
    ).rejects.toMatchObject({ code: 'server_not_found' });
    expect(world.outbound).toEqual([]);
    await expect(service.startConnection(slack)).rejects.toMatchObject({
      code: 'transient',
    });
    expect(world.outbound[0]).toMatch(/^https:\/\/mcp\.slack\.com\//);
  });
});

describe('reading connections', () => {
  it('shows an admin who connected each, where it is used, and their own connectors they could share', async () => {
    tables.projects.push(
      project(9, PRIVATE, 'Private notes', setup([], [LINEAR]), {
        visibility: 'PRIVATE',
      }),
    );
    const web = { id: WEB, name: 'Acme web' };
    expect(
      await listOrganizationConnections(ADMIN, ORG, undefined, 'canopy'),
    ).toEqual({
      organizationId: ORG,
      connections: [
        {
          id: LINEAR,
          serverKey: 'linear',
          configId: 'org-1',
          name: 'Acme Linear',
          serviceName: 'Linear',
          label: 'Acme Linear',
          identityKind: 'user',
          status: 'connected',
          connectedBy: { name: 'Dana' },
          connectedAt: '2026-11-01T00:00:00.000Z',
          organizationDefault: true,
          projects: [web],
          excludedProjects: [{ id: MOBILE, name: 'Acme mobile' }],
        },
        expect.objectContaining({
          id: GITHUB,
          name: 'GitHub',
          connectedBy: null,
          organizationDefault: false,
          projects: [web],
          excludedProjects: [],
        }),
      ],
      catalog: ['linear', 'notion', 'sentry'].map((serverKey) =>
        expect.objectContaining({ serverKey }),
      ),
      yours: [
        { serverKey: 'linear', name: 'My Linear' },
        { serverKey: 'notion', name: 'Notion' },
      ],
    });
  });

  it('lists tools to admins, and to a member only through a project that holds the connection', async () => {
    const tools = [
      {
        name: 'list_issues',
        title: 'List',
        description: 'All',
        readOnly: true,
      },
      { name: 'create_issue' },
    ];
    const list = (userId: number, id: string, projectId?: string) =>
      listOrganizationConnectionTools(userId, ORG, id, projectId);
    expect(await list(ADMIN, LINEAR)).toEqual({ tools });
    expect(await list(MEMBER, LINEAR, WEB)).toEqual({ tools });
    await expect(list(STRANGER, LINEAR, WEB)).rejects.toMatchObject({
      code: 'permissionDenied',
    });
    for (const [id, projectId] of [
      [GITHUB, WEB],
      [LINEAR, MOBILE],
    ])
      await expect(list(MEMBER, id, projectId)).rejects.toMatchObject({
        code: 'notFound',
      });
  });

  it('pages and filters who used what, newest first', async () => {
    const use = (n: number, by: number, overrides: Row = {}): Row => ({
      id: BigInt(n),
      organizationId: 1,
      createdAt: new Date(Date.UTC(2026, 10, 17, 0, n)),
      connectionId: 1,
      connectionName: 'Acme Linear',
      connection: { externalId: LINEAR },
      userId: tables.people[by].userId,
      user: tables.people[by].user,
      trackedWorkspaceId: 1,
      trackedWorkspace: { externalId: WEB },
      projectName: 'Acme web',
      chatId: `chat-${n}`,
      runKind: 'attended',
      method: 'tools/call',
      tool: 'list_issues',
      outcome: 'ALLOWED',
      reason: null,
      ...overrides,
    });
    tables.uses = [
      use(1, 0),
      use(2, 0, { connectionId: 2 }),
      use(3, 1, { outcome: 'REFUSED', reason: 'toolLimited' }),
      use(4, 1, { trackedWorkspaceId: null, projectName: null, chatId: null }),
      use(5, 1, { organizationId: 2 }),
    ];
    const list = (
      input: Omit<
        Parameters<typeof listSharedConnectionUses>[1],
        'organizationId'
      >,
    ) => listSharedConnectionUses(ADMIN, { organizationId: ORG, ...input });
    const first = await list({ limit: 2 });
    expect(first).toMatchObject({
      uses: [
        { id: '4', project: null, chatId: null, outcome: 'allowed' },
        {
          id: '3',
          at: '2026-11-17T00:03:00.000Z',
          connection: { id: LINEAR, name: 'Acme Linear' },
          person: { id: uuid('d2'), name: 'Sam' },
          project: { id: WEB, name: 'Acme web' },
          outcome: 'refused',
          reason: 'toolLimited',
        },
      ],
      nextCursor: '3',
      filters: {
        projects: [{ name: 'Acme web' }, { name: 'Acme mobile' }],
        people: [{ name: 'Priya' }, { name: 'Sam' }],
      },
    });
    const ids = async (input: Parameters<typeof list>[0]) => {
      const { uses, nextCursor } = await list(input);
      expect(nextCursor).toBeNull();
      return uses.map(({ id }) => id).join();
    };
    expect(await ids({ limit: 2, cursor: '3' })).toBe('2,1');
    expect(await ids({ connectionId: GITHUB })).toBe('2');
    expect(await ids({ projectId: WEB, personId: uuid('d1') })).toBe('2,1');
    for (const nothing of [
      { connectionId: FOREIGN },
      { projectId: uuid('ff') },
      { personId: 'not-an-id' },
      { cursor: 'not-a-cursor' },
    ])
      expect(await ids(nothing)).toBe('');
  });

  it('offers to end the connections only an archived project used, to admins', async () => {
    const offered = (userId: number): Promise<unknown> =>
      Reflect.apply(connectionsOnlyArchivedProjectUsed, undefined, [
        mockDb,
        userId,
        1,
        1,
      ]);
    stored(WEB).state = 'ARCHIVED';
    expect(await offered(ADMIN)).toEqual([
      { id: LINEAR, name: 'Acme Linear' },
      { id: GITHUB, name: 'GitHub' },
    ]);
    expect(await offered(MEMBER)).toEqual([]);
    stored(MOBILE).capabilitySetup = setup([GITHUB], [LINEAR]);
    expect(await offered(ADMIN)).toEqual([{ id: LINEAR, name: 'Acme Linear' }]);
    tables.connections[0].status = 'DISCONNECTED';
    expect(await offered(ADMIN)).toEqual([]);
  });
});

describe('ending a connection', () => {
  const remove = (id: string) => removeOrganizationConnection(ADMIN, ORG, id);

  it('disconnects one and keeps it listed', async () => {
    expect(
      await disconnectOrganizationConnection(ADMIN, ORG, LINEAR),
    ).toMatchObject({ id: LINEAR, status: 'disconnected' });
    expect(heldConnections()).toContain(LINEAR);
  });

  it('removes one from the defaults and every project, keeping an edit saved meanwhile', async () => {
    tables.projects.push(project(3, uuid('b3'), 'Acme docs', null));
    tables.connections[0].clientRegistrationId = 41;
    world.onLock = () => {
      tables.connections[0].clientRegistrationId = 42;
    };
    world.beforeProjectWrite = () => {
      world.beforeProjectWrite = () => {};
      assign(stored(WEB), {
        capabilitySetup: setup([GITHUB, LINEAR], [], {
          [LINEAR]: ['list_issues'],
          [GITHUB]: ['read_repo'],
        }),
        capabilitySetupRevision: { increment: 1 },
      });
    };
    expect(await remove(LINEAR)).toEqual({
      projects: [
        { id: WEB, name: 'Acme web' },
        { id: uuid('b3'), name: 'Acme docs' },
      ],
    });
    expect(heldConnections()).toEqual([GITHUB, RETIRED_SLACK]);
    expect(tables.defaults).toMatchObject([
      { connectorItems: [], revision: 2 },
    ]);
    expect(tables.projects).toMatchObject([
      {
        capabilitySetup: setup([GITHUB], [], { [GITHUB]: ['read_repo'] }),
        capabilitySetupRevision: 3,
      },
      { capabilitySetup: setup([], []), capabilitySetupRevision: 2 },
      { capabilitySetup: null, capabilitySetupRevision: 2 },
    ]);
    expect(world.retired).toEqual([42]);
  });

  it('blocks a first defaults save that was checked before the removal', async () => {
    tables.defaults = [];
    await remove(GITHUB);
    expect(tables.defaults).toMatchObject([{ revision: 2 }]);
  });

  it('gives up with a retryable answer, removing nothing, when projects keep changing', async () => {
    world.beforeProjectWrite = () => {
      assign(stored(WEB), { capabilitySetupRevision: { increment: 1 } });
    };
    const failure = await remove(LINEAR).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    expect(
      CORE_INTEGRATION_ORGANIZATION_CONNECTION_INSTRUCTION_DEFINITIONS[
        'core.integration.sharedConnection.remove'
      ].error.safeParse(Object(failure).payload).success,
    ).toBe(true);
    expect(heldConnections()).toContain(LINEAR);
  });
});

describe('connecting for the organization', () => {
  it('starts a sign-in as the organization and names the new connection', async () => {
    expect(await connect('notion')).toEqual({
      authorizationUrl: 'https://notion.example/oauth',
      signInPath: '/authorize?state=s',
      connectionId: NEW,
    });
    expect(world.started).toEqual([
      expect.objectContaining({
        serverKey: 'notion',
        owner: { organizationId: 1 },
      }),
    ]);
  });

  it('shares it with a project at once, keeping the project’s other connectors', async () => {
    expect(await connect('notion', WEB)).toMatchObject({ connectionId: NEW });
    expect(connectorsOf(WEB)).toEqual({
      added: [ref(GITHUB), ref(NEW)],
      removed: [],
      limits: { [LINEAR]: ['list_issues'] },
    });
    expect(stored(WEB).capabilitySetupRevision).toBe(2);
  });

  const full = () =>
    setup(
      Array.from({ length: CAPABILITY_SETUP_ITEM_LIMIT }, (_, n) =>
        uuid(String(n)),
      ),
      [],
    );
  it.each<[string, string, string | undefined, Row, object]>([
    ['Slack', 'slack', undefined, {}, { code: 'serverUnavailable' }],
    [
      'a custom server',
      `custom:${uuid('1')}`,
      undefined,
      {},
      { code: 'serverUnavailable' },
    ],
    ['an unknown project', 'notion', uuid('ff'), {}, { code: 'notFound' }],
    [
      'another organization’s project',
      'notion',
      WEB,
      { ownerOrganizationId: 2 },
      { code: 'notFound' },
    ],
    [
      'a project the admin can’t change',
      'notion',
      MOBILE,
      {},
      { code: 'permissionDenied' },
    ],
    [
      'a deleted project',
      'notion',
      WEB,
      { state: 'DELETED' },
      { code: 'notFound' },
    ],
    [
      'a full project',
      'notion',
      WEB,
      { capabilitySetup: full() },
      { payload: { kind: 'failed_precondition' } },
    ],
  ])(
    'refuses %s before anything is created',
    async (_name, serverKey, projectId, state, refusal) => {
      Object.assign(stored(WEB), state);
      await expect(connect(serverKey, projectId)).rejects.toMatchObject(
        refusal,
      );
      expect(world.started).toEqual([]);
    },
  );

  it('takes the new connection away again when the project keeps changing', async () => {
    let interfering = 5;
    world.beforeProjectWrite = () => {
      if (interfering-- > 0)
        assign(stored(WEB), { capabilitySetupRevision: { increment: 1 } });
    };
    await expect(connect('notion', WEB)).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    expect(heldConnections()).not.toContain(NEW);
  });

  it('never writes back a connection removed while it is being shared', async () => {
    world.beforeProjectWrite = () => {
      world.beforeProjectWrite = () => {};
      tables.connections = tables.connections.filter(
        (row) => row.externalId !== NEW,
      );
      assign(stored(WEB), { capabilitySetupRevision: { increment: 1 } });
    };
    await expect(connect('notion', WEB)).rejects.toMatchObject({
      code: 'notFound',
    });
    expect(JSON.stringify(tables.projects)).not.toContain(NEW);
  });
});

describe('choosing where a connection is used', () => {
  beforeEach(() => {
    tables.projects.push(
      project(9, PRIVATE, 'Private notes', null, { visibility: 'PRIVATE' }),
    );
  });

  it('becomes a default while every project not chosen, private ones included, stays off', async () => {
    stored(MOBILE).capabilitySetup = setup([], [LINEAR], {
      [GITHUB]: ['search'],
    });
    expect(
      await setProjects(GITHUB, { ...NO_CHANGE, everyProject: true }),
    ).toMatchObject({
      organizationDefault: true,
      projects: [{ id: WEB, name: 'Acme web' }],
    });
    expect(tables.defaults).toMatchObject([
      { connectorItems: [ref(LINEAR), ref(GITHUB)], revision: 2 },
    ]);
    expect(connectorsOf(MOBILE)).toEqual({
      added: [],
      removed: [ref(LINEAR), ref(GITHUB)],
      limits: { [GITHUB]: ['search'] },
    });
    expect(connectorsOf(PRIVATE)).toMatchObject({ removed: [ref(GITHUB)] });
  });

  it('stops being a default: visible projects keep it, chosen ones gain it, private and archived ones are not bound', async () => {
    const limited = setup([], [], { [LINEAR]: ['search'] });
    stored(PRIVATE).capabilitySetup = limited;
    tables.projects.push(
      project(8, uuid('b8'), 'Old', null, { state: 'ARCHIVED' }),
    );
    const { organizationDefault, projects } = await setProjects(LINEAR, {
      everyProject: false,
      expectedEveryProject: true,
      changes: [{ projectId: MOBILE, use: true, using: false }],
    });
    expect(organizationDefault).toBe(false);
    expect(projects.map(({ id }) => id)).toEqual([WEB, MOBILE]);
    expect(stored(PRIVATE).capabilitySetup).toEqual(limited);
    expect(stored(uuid('b8')).capabilitySetup).toBeNull();
    expect(connectorsOf(WEB)).toEqual({
      added: [ref(GITHUB), ref(LINEAR)],
      removed: [],
      limits: { [LINEAR]: ['list_issues'] },
    });
  });

  it('turns one project off, with its tool limits, and leaves other projects’ choices alone', async () => {
    const both = setup([LINEAR], [LINEAR]);
    stored(MOBILE).capabilitySetup = both;
    await setProjects(LINEAR, {
      everyProject: true,
      expectedEveryProject: true,
      changes: [{ projectId: WEB, use: false, using: true }],
    });
    expect(connectorsOf(WEB)).toEqual({
      added: [ref(GITHUB)],
      removed: [ref(LINEAR)],
      limits: {},
    });
    expect(stored(MOBILE).capabilitySetup).toEqual(both);
  });

  const change = (projectId: string, use: boolean, using: boolean) => ({
    everyProject: true,
    expectedEveryProject: true,
    changes: [{ projectId, use, using }],
  });
  it.each<[string, Projects, string]>([
    [
      'the default moved since it was read',
      { ...NO_CHANGE, everyProject: true },
      'changed',
    ],
    [
      'a chosen project moved since it was read',
      change(WEB, false, false),
      'changed',
    ],
    [
      'the admin can’t see a chosen project',
      change(PRIVATE, false, true),
      'notFound',
    ],
  ])('writes nothing when %s', async (_name, input, code) => {
    const before = structuredClone(tables);
    await expect(setProjects(LINEAR, input)).rejects.toMatchObject({ code });
    expect(tables).toEqual(before);
  });

  it('refuses one more default than an organization can hold', async () => {
    tables.defaults[0].connectorItems = full();
    await expect(
      setProjects(GITHUB, { ...NO_CHANGE, everyProject: true }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.integration.sharedConnection.tooMany',
      },
    });
  });

  function full() {
    return Array.from({ length: CAPABILITY_SETUP_ITEM_LIMIT }, (_, n) =>
      ref(uuid(String(n))),
    );
  }
});
