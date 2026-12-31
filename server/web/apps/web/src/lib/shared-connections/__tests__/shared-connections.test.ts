jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/auth', () => ({}));
const mockToolListings: string[] = [];
jest.mock('@/lib/mcp-connections/tool-listing', () => ({
  listOrganizationUpstreamTools: async (
    _user: unknown,
    _organizationId: number,
    id: string,
  ) => {
    mockToolListings.push(id);
    Object.assign(connection(id), { readOnlyTools: ['read_channel'] });
  },
}));

process.env.BETTER_AUTH_SECRET = 'shared-connections-test-secret';

import {
  CORE_INTEGRATION_SHARED_CONNECTION_INSTRUCTION_DEFINITIONS,
  SharedConnectionSessionIssueResultSchema,
  type StoredProjectCapabilitySetup,
} from '@canopy/protocol/canopy-core';
import { McpToolGate } from '@/lib/mcp-connections/tool-gate';
import { prisma } from '@/lib/prisma';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { webCoreGrants } from '@/lib/web-core/manifest';
import { WEB_CORE_SHARED_CONNECTION_HANDLERS } from '@/lib/web-core/shared-connections';
import {
  queueSharedConnectionExpiryNotices,
  sharedConnectionNoticeEmail,
} from '../admin-notices';
import { prismaSharedConnectionStore } from '../prisma-store';
import { authorizeSharedConnectionCall } from '../service';
import {
  jsonRpcCall,
  pruneExpiredSharedConnectionUsage,
  recordSharedConnectionUse,
} from '../usage';

const id = (tail: string): string =>
  `00000000-0000-4000-8000-0000000000${tail}`;
const ACME = { id: 1, externalId: id('a1'), deletedAt: null };
const GLOBEX = { id: 2, externalId: id('a2'), deletedAt: null };
const [WEB, MOBILE, GLOBEX_WEB, SECRET] = ['b1', 'b2', 'b3', 'b4'].map(id);
const [NOTION, LINEAR, GITHUB] = ['c1', 'c2', 'c3'].map(id);
const ALICE = 10;
const BOB = 11;
const DAN = 13;
const DAY = 24 * 60 * 60_000;

type Row = Record<string, unknown>;
type Connectors = StoredProjectCapabilitySetup['connectors'];
const project = (
  rowId: number,
  externalId: string | undefined,
  name: string,
  connectors: Partial<Connectors>,
  change: Row = {},
): Row => ({
  id: rowId,
  externalId,
  name,
  state: 'ACTIVE',
  visibility: 'ORGANIZATION',
  ownerType: 'ORGANIZATION',
  ownerOrganization: ACME,
  ownerOrganizationId: ACME.id,
  capabilitySetupRevision: 1,
  capabilitySetup: {
    version: 1,
    added: [],
    removed: [],
    dismissedRecommendations: [],
    connectors: { added: [], removed: [], limits: {}, ...connectors },
  },
  ...change,
});
const connector = (externalId = '') =>
  ({ kind: 'connector', id: externalId }) as const;
const connected = (
  rowId: number,
  externalId: string | undefined,
  serverKey: string,
  change: Row = {},
): Row => ({
  id: rowId,
  externalId,
  ownerOrganizationId: ACME.id,
  serverKey,
  configId: 'default',
  displayName: serverKey,
  label: null,
  identityKind: 'USER',
  status: 'CONNECTED',
  connectedAt: new Date(Date.now() - DAY),
  routeId: `route-${serverKey}`,
  enabled: true,
  enabledTools: null,
  readOnlyTools: null,
  readOnlyToolsAt: null,
  ...change,
});
const seed = (): Record<string, Row[]> => ({
  organizationUser: [ALICE, BOB, DAN].map((userId) => ({
    organizationId: ACME.id,
    userId,
    createdAt: new Date(0),
  })),
  trackedWorkspace: [
    project(1, WEB, 'Acme web', {
      limits: { [NOTION ?? '']: ['read_channel'] },
    }),
    project(2, MOBILE, 'Acme mobile', {
      added: [connector(LINEAR)],
      removed: [connector(NOTION)],
    }),
    project(
      3,
      GLOBEX_WEB,
      'Globex',
      { added: [connector(GITHUB)] },
      { ownerOrganization: GLOBEX, ownerOrganizationId: GLOBEX.id },
    ),
    project(4, SECRET, 'Acme secret', {}, { visibility: 'PRIVATE' }),
  ],
  organizationCapabilityDefaults: [
    {
      organizationId: ACME.id,
      items: [],
      connectorItems: [connector(NOTION)],
      revision: 1,
    },
  ],
  trackedWorkspaceUserGrant: [
    { trackedWorkspaceId: 1, userId: ALICE },
    { trackedWorkspaceId: 2, userId: ALICE },
  ],
  trackedWorkspaceTeamGrant: [{ trackedWorkspaceId: 1, member: DAN }],
  trackedWorkspaceOrganizationGrant: [{ trackedWorkspaceId: 1 }],
  workspaceInstance: [
    { trackedWorkspaceId: 1, actorUserId: ALICE, state: 'READY' },
    { trackedWorkspaceId: 2, actorUserId: ALICE, state: 'READY' },
    { trackedWorkspaceId: 1, actorUserId: DAN, state: 'READY' },
  ],
  user: [{ id: ALICE, name: 'Alice Example' }],
  mcpConnection: [
    connected(1, NOTION, 'notion', {
      label: 'Acme Notion',
      enabledTools: ['read_channel', 'post_message'],
    }),
    connected(2, LINEAR, 'linear', {
      displayName: 'Linear',
      readOnlyTools: ['list_issues'],
      readOnlyToolsAt: new Date(Date.now() - 60 * 60_000),
    }),
    connected(3, GITHUB, 'github', { ownerOrganizationId: GLOBEX.id }),
  ],
});
let data = seed();
const rowsOf = (name: string): Row[] => (data[name] ??= []);
const without = (name: string, ...gone: [string, unknown][]): void => {
  data[name] = rowsOf(name).filter(
    (row) => !gone.every(([field, value]) => row[field] === value),
  );
};
function connection(externalId: string | undefined): Row {
  const row = rowsOf('mcpConnection').find((r) => r.externalId === externalId);
  if (row === undefined) throw new Error('No such connection.');
  return row;
}
const archive = (): void => {
  Object.assign(rowsOf('trackedWorkspace')[0] ?? {}, { state: 'ARCHIVED' });
};

const isRow = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !(value instanceof Date);
const matches = (row: Row, where: Row): boolean =>
  Object.entries(where).every(([field, want]) => {
    if (!(field in row) && !field.includes('_')) return true;
    if (!isRow(want)) return row[field] === want;
    if (field.includes('_')) return matches(row, want);
    const value = Number(row[field]);
    return (
      (!Array.isArray(want.in) || want.in.includes(row[field])) &&
      (want.gt === undefined || value > Number(want.gt)) &&
      (want.gte === undefined || value >= Number(want.gte)) &&
      (want.lt === undefined || value < Number(want.lt))
    );
  });
interface Query {
  where: Row;
  data: Row;
  take?: number;
  orderBy?: Record<string, 'asc' | 'desc'>;
}
const table = (name: string) => {
  const find = async ({ where, take, orderBy = {} }: Query): Promise<Row[]> => {
    const found = rowsOf(name).filter((row) => matches(row, where));
    for (const [field, direction] of Object.entries(orderBy))
      found.sort(
        (a, b) =>
          (Number(a[field]) - Number(b[field])) *
          (direction === 'asc' ? 1 : -1),
      );
    return found.slice(0, take);
  };
  const first = async (query: Query) => (await find(query))[0] ?? null;
  return {
    findUnique: first,
    findFirst: first,
    findMany: find,
    count: async (query: Query) => (await find(query)).length,
    create: async ({ data: row }: Query) => {
      const created = {
        id: BigInt(rowsOf(name).length + 1),
        createdAt: new Date(),
        ...row,
      };
      rowsOf(name).push(created);
      return created;
    },
    deleteMany: async (query: Query) => {
      const found = await find(query);
      data[name] = rowsOf(name).filter((row) => !found.includes(row));
      return { count: found.length };
    },
  };
};
const tables = Object.fromEntries(
  [
    'organizationUser',
    'trackedWorkspace',
    'organizationCapabilityDefaults',
    'trackedWorkspaceUserGrant',
    'trackedWorkspaceOrganizationGrant',
    'workspaceInstance',
    'user',
    'sharedConnectionChatClaim',
    'sharedConnectionAdminNotice',
    'sharedConnectionUsageEvent',
  ].map((name) => [name, table(name)]),
);
Object.assign(prisma, {
  ...tables,
  trackedWorkspaceTeamGrant: {
    count: async ({
      where,
    }: {
      where: {
        trackedWorkspaceId: number;
        team: { users: { some: { userId: number } } };
      };
    }) =>
      rowsOf('trackedWorkspaceTeamGrant').filter(
        (grant) =>
          grant.trackedWorkspaceId === where.trackedWorkspaceId &&
          grant.member === where.team.users.some.userId,
      ).length,
  },
  mcpConnection: {
    findMany: async (query: Query) =>
      (await table('mcpConnection').findMany(query)).map((row) => ({
        ...row,
        adminNotices: rowsOf('sharedConnectionAdminNotice')
          .filter(({ connectionId }) => connectionId === row.id)
          .slice(-1),
      })),
  },
  $executeRaw: async () => 0,
  $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(prisma),
});

const desktop = (userId: number): WebCoreSession => ({
  ...webCoreTestSession(userId),
  auth: { kind: 'desktop-key', userApiKeyId: userId * 10 },
  principalId: `user:${userId}`,
});
const browser: WebCoreSession = {
  ...desktop(ALICE),
  auth: { kind: 'browser', sessionId: 1 },
};

const ISSUE = 'core.integration.sharedConnection.session.issue';
interface Request {
  chatId?: string;
  run?: 'scheduled';
  writes?: Row;
}
async function issue(
  projectId: string | undefined,
  request: Request = {},
  session = desktop(ALICE),
) {
  const params = { projectId, chatId: `chat-${projectId}`, ...request };
  const operation = WEB_CORE_SHARED_CONNECTION_HANDLERS[ISSUE];
  return SharedConnectionSessionIssueResultSchema.parse(
    await operation?.handle({ session, params }),
  );
}
const refusal = (...request: Parameters<typeof issue>): Promise<unknown> =>
  issue(...request).then(
    () => 'issued',
    (error: unknown) =>
      isRow(error) && 'payload' in error ? error.payload : error,
  );
const claimFor = async (projectId: string | undefined): Promise<string> =>
  (await issue(projectId)).claim;

const call = (
  connectionId: string | undefined,
  claimToken: string | null,
  caller = { userId: ALICE, apiKeyId: ALICE * 10 },
) => {
  const row = connection(connectionId);
  const tools = (value: unknown) =>
    Array.isArray(value) ? value.map(String) : null;
  return authorizeSharedConnectionCall(prismaSharedConnectionStore, {
    caller,
    connection: {
      externalId: String(row.externalId),
      ownerOrganizationId: Number(row.ownerOrganizationId),
      name: String(row.label ?? row.displayName),
      enabledTools: tools(row.enabledTools),
      readOnlyTools: tools(row.readOnlyTools),
    },
    claimToken,
  });
};
async function allowed(...input: Parameters<typeof call>) {
  const decision = await call(...input);
  if (!decision.ok) throw new Error(decision.message);
  return decision;
}
const code = (name: string) => ({
  code: `core.integration.sharedConnection.${name}`,
});

beforeEach(() => {
  data = seed();
  mockToolListings.splice(0);
});

describe('a chat’s claim to its project’s connections', () => {
  it('lists what the project shares, with its limits, to people and teams on it', async () => {
    const grants = webCoreGrants('user:alice', {
      kind: 'desktop-key',
      userApiKeyId: 100,
    });
    const { requiredGrants } =
      CORE_INTEGRATION_SHARED_CONNECTION_INSTRUCTION_DEFINITIONS[ISSUE];
    for (const grant of requiredGrants) expect(grants.has(grant)).toBe(true);

    for (const person of [ALICE, DAN])
      expect(await issue(WEB, {}, desktop(person))).toMatchObject({
        project: { id: WEB, name: 'Acme web' },
        connections: [
          {
            id: NOTION,
            name: 'Acme Notion',
            identityKind: 'user',
            routeId: 'route-notion',
            tools: ['read_channel'],
          },
        ],
      });
    expect((await issue(MOBILE)).connections).toMatchObject([{ id: LINEAR }]);
    Object.assign(connection(NOTION), { serverKey: 'slack' });
    expect((await issue(WEB)).connections).toEqual([]);
  });

  it.each<[string, () => Promise<unknown>, object]>([
    [
      'someone who only sees the project',
      () => refusal(WEB, {}, desktop(BOB)),
      { kind: 'permission_denied', ...code('notOnProject') },
    ],
    [
      'another organization’s project',
      () => refusal(GLOBEX_WEB),
      { kind: 'not_found' },
    ],
    [
      'a project not set up on their computer',
      () => {
        without('workspaceInstance', ['trackedWorkspaceId', 2]);
        return refusal(MOBILE);
      },
      code('projectNotSetUp'),
    ],
    ['a browser', () => refusal(WEB, {}, browser), code('desktopOnly')],
    [
      'an archived project',
      () => {
        archive();
        return refusal(WEB);
      },
      code('projectArchived'),
    ],
    [
      'a chat of another project',
      async () => {
        await issue(MOBILE, { chatId: 'chat-1' });
        await issue(MOBILE, { chatId: 'chat-1' });
        return refusal(WEB, { chatId: 'chat-1' });
      },
      code('chatInOtherProject'),
    ],
    [
      'an attended chat with a write list',
      () => refusal(MOBILE, { writes: { [LINEAR ?? '']: ['create_issue'] } }),
      { kind: 'invalid_argument' },
    ],
  ])('is refused for %s', async (_case, ask, expected) => {
    expect(await ask()).toMatchObject(expected);
  });

  it.each(['ACTIVE', 'ARCHIVED'])(
    'never names a private project (%s) to someone who can’t see it',
    async (state) => {
      Object.assign(rowsOf('trackedWorkspace')[3] ?? {}, { state });
      const refused = await refusal(SECRET, {}, desktop(BOB));
      expect(refused).toMatchObject({ kind: 'not_found' });
      expect(JSON.stringify(refused)).not.toContain('Acme secret');
    },
  );
});

describe('every call through the proxy', () => {
  it('stays within the project’s limit and is recorded without its arguments', async () => {
    const decision = await allowed(NOTION, await claimFor(WEB));
    expect(decision.tools).toEqual(['read_channel']);
    expect(decision.writeRefusal('read_channel')).toBeNull();
    const gate = new McpToolGate(decision.tools, decision.toolRefusalMessage);
    const listed = (...names: string[]) => ({
      jsonrpc: '2.0',
      id: 1,
      result: { tools: names.map((name) => ({ name })) },
    });
    expect(
      gate.filterToolsListResponse(listed('read_channel', 'post_message')),
    ).toEqual(listed('read_channel'));
    const request = (name: string) => ({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name, arguments: { secret: 'never kept' } },
    });
    expect(gate.rejectDisabledToolCall(request('post_message'))).toMatchObject({
      id: 2,
      error: {
        code: -32602,
        message:
          'post_message is turned off for Acme Notion in the project Acme web.',
      },
    });

    const used = jsonRpcCall(request('read_channel'));
    await recordSharedConnectionUse({
      organizationId: decision.project.organizationId,
      connection: { id: 1, name: 'Acme Notion' },
      userId: ALICE,
      project: decision.project,
      chatId: decision.claim.chat,
      runKind: decision.claim.run,
      method: used?.method ?? '',
      tool: used?.tool ?? null,
      outcome: 'ALLOWED',
      reason: null,
    });
    const [record] = rowsOf('sharedConnectionUsageEvent');
    expect(record).toMatchObject({
      organizationId: ACME.id,
      connectionId: 1,
      connectionName: 'Acme Notion',
      userId: ALICE,
      trackedWorkspaceId: 1,
      projectName: 'Acme web',
      chatId: `chat-${WEB}`,
      runKind: 'attended',
      method: 'tools/call',
      tool: 'read_channel',
      outcome: 'ALLOWED',
      reason: null,
    });
    expect(Object.values(record ?? {}).join()).not.toContain('never kept');
  });

  it.each<[string, string | undefined, string | undefined, string]>([
    ['another project’s connection', LINEAR, WEB, 'notInProject'],
    ['a connection its project removed', NOTION, MOBILE, 'notInProject'],
    ['another organization’s', GITHUB, MOBILE, 'otherOrganization'],
  ])('is refused for %s', async (_case, connectionId, projectId, reason) => {
    const refused = await call(connectionId, await claimFor(projectId));
    expect(refused).toMatchObject({ ok: false, reason });
  });

  it('needs the caller’s own claim', async () => {
    const claim = await claimFor(WEB);
    const other = { userId: BOB, apiKeyId: ALICE * 10 };
    for (const refused of [
      await call(NOTION, null),
      await call(NOTION, `${claim}x`),
      await call(NOTION, claim, other),
      await call(NOTION, claim, { userId: ALICE, apiKeyId: 999 }),
    ])
      expect(refused).toMatchObject({ ok: false, reason: 'claimInvalid' });
  });

  it.each<[string, () => void, string, string]>([
    [
      'its connection leaving the project',
      () => without('organizationCapabilityDefaults'),
      'notInProject',
      "Acme Notion isn't shared with the project Acme web.",
    ],
    [
      'the person leaving the project',
      () => without('trackedWorkspaceUserGrant', ['trackedWorkspaceId', 1]),
      'notOnProject',
      "You aren't on the project Acme web any more, so you can't use Acme Notion. Ask a project admin to add you.",
    ],
    [
      'the project being archived',
      archive,
      'projectArchived',
      'The project Acme web is archived, so Acme Notion is off there.',
    ],
  ])('stops at once after %s', async (_case, change, reason, message) => {
    const claim = await claimFor(WEB);
    await allowed(NOTION, claim);
    change();
    expect(await call(NOTION, claim)).toMatchObject({
      ok: false,
      reason,
      message,
    });
  });

  it('is kept on record for 180 days', async () => {
    const now = new Date('2026-11-17T00:00:00Z');
    data.sharedConnectionUsageEvent = [181, 179].map((days) => ({
      id: days,
      createdAt: new Date(now.getTime() - days * DAY),
    }));
    expect(
      await pruneExpiredSharedConnectionUsage({ now, batchSize: 10 }),
    ).toEqual({ deleted: 1, hasMore: false });
    expect(rowsOf('sharedConnectionUsageEvent')).toMatchObject([{ id: 179 }]);
  });
});

describe('a scheduled run', () => {
  const nightly = { chatId: 'nightly', run: 'scheduled' } as const;

  it('may only read, and make the writes it was allowed', async () => {
    const writes = {
      [LINEAR ?? '']: ['create_issue'],
      [NOTION ?? '']: ['post_message'],
    };
    const { claim } = await issue(MOBILE, { ...nightly, writes });
    const decision = await allowed(LINEAR, claim);
    expect(decision.claim).toMatchObject({
      run: 'scheduled',
      w: { [LINEAR ?? '']: ['create_issue'] },
    });
    expect(decision.claim.w).not.toHaveProperty([NOTION ?? '']);
    expect(decision.writeRefusal('list_issues')).toBeNull();
    expect(decision.writeRefusal('create_issue')).toBeNull();
    expect(decision.writeRefusal('delete_issue')).toMatch(
      /delete_issue changes something in Linear, and this scheduled run wasn't allowed to/,
    );
    expect(mockToolListings).toEqual([]);
  });

  it('first asks a connection which tools only read, if it never has', async () => {
    const { claim } = await issue(WEB, nightly);
    expect(mockToolListings).toEqual([NOTION]);
    const decision = await allowed(NOTION, claim);
    expect(decision.writeRefusal('read_channel')).toBeNull();
    expect(decision.writeRefusal('post_message')).not.toBeNull();
  });

  it.each<[string, () => void]>([
    ['the organization', () => without('organizationUser', ['userId', ALICE])],
    [
      'the project',
      () => without('trackedWorkspaceUserGrant', ['trackedWorkspaceId', 2]),
    ],
  ])(
    'stops when its author leaves %s, telling admins once',
    async (_case, leave) => {
      const { claim } = await issue(MOBILE, nightly);
      leave();
      const message =
        'Alice Example is no longer on this project, so this scheduled run can’t use its shared connections.';
      expect(await refusal(MOBILE, nightly)).toMatchObject({
        ...code('notOnProject'),
        message,
      });
      expect(await call(LINEAR, claim)).toMatchObject({
        ok: false,
        reason: 'notOnProject',
        message,
      });
      expect(rowsOf('sharedConnectionAdminNotice')).toMatchObject([
        {
          organizationId: ACME.id,
          kind: 'memberDeparted',
          connectionId: null,
          trackedWorkspaceId: 2,
          projectName: 'Acme mobile',
          userId: ALICE,
          tool: null,
        },
      ]);
    },
  );

  it('tells admins nothing about someone never on the project, or a chat they attend', async () => {
    expect(await refusal(WEB, nightly, desktop(BOB))).toMatchObject({
      message:
        "You aren't on the project Acme web, so you can't use its shared connections. Ask a project admin to add you.",
    });
    await issue(MOBILE, nightly);
    without('organizationUser', ['userId', ALICE]);
    expect(await refusal(MOBILE)).toMatchObject({ kind: 'not_found' });
    expect(rowsOf('sharedConnectionAdminNotice')).toEqual([]);
  });
});

describe('an expired sign-in', () => {
  const REAUTH = { status: 'REAUTH_REQUIRED' };
  const sweep = async (): Promise<unknown[]> => {
    await queueSharedConnectionExpiryNotices({ batchSize: 2 });
    return rowsOf('sharedConnectionAdminNotice').map((n) => n.connectionId);
  };

  it('is told to admins once, however many came before it, and again when it next expires', async () => {
    const rows = [4, 5, 6].map((rowId) =>
      connected(rowId, id(`d${rowId}`), 'linear', REAUTH),
    );
    rowsOf('mcpConnection').push(...rows);
    expect(await sweep()).toEqual([4, 5]);
    expect(await sweep()).toEqual([4, 5, 6]);
    expect(await sweep()).toEqual([4, 5, 6]);
    const later = connected(7, id('d7'), 'linear', {
      ...REAUTH,
      label: 'Acme Linear',
    });
    rowsOf('mcpConnection').push(later);
    expect(await sweep()).toEqual([4, 5, 6, 7]);
    const notice = rowsOf('sharedConnectionAdminNotice')[3];
    expect(notice).toMatchObject({
      kind: 'connectionNeedsSignIn',
      connectionName: 'Acme Linear',
    });
    Object.assign(notice ?? {}, { createdAt: new Date(Date.now() - 2 * DAY) });
    expect(await sweep()).toEqual([4, 5, 6, 7, 7]);
    expect(await sweep()).toEqual([4, 5, 6, 7, 7]);
  });

  it('is emailed with the connection’s name and nothing about a person', () => {
    const email = sharedConnectionNoticeEmail(
      {
        externalId: id('f1'),
        kind: 'connectionNeedsSignIn',
        connectionName: 'Acme Linear',
        projectName: null,
        personName: null,
        tool: null,
        organization: { externalId: ACME.externalId, name: 'Acme' },
      },
      [{ email: 'admin@acme.example', name: 'Ada' }],
      'https://app.example',
    );
    expect(email?.data).toEqual({
      kind: 'connectionNeedsSignIn',
      connectionName: 'Acme Linear',
      organizationName: 'Acme',
      pageUrl: `https://app.example/organization/${ACME.externalId}/settings?tab=integrations`,
    });
  });
});
