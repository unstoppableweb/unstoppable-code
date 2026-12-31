import { CatalogEntrySchema } from '@canopy/protocol/canopy-core';
import { capabilityEntries } from '@/lib/web-core/catalogs/entries';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { WEB_CORE_MCP_HOST_OPERATIONS } from '@/lib/web-core/mcp-host-requests';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import {
  desktopCatalogState,
  desktopServingByConnection,
} from '../host-requests';

interface ConnectionRow {
  id: number;
  externalId: string;
  userId: number;
  kind: string;
  serverKey: string;
  configId: string;
  hostApiKeyId: number;
  servingState: string | null;
  servingCause: string | null;
  servingMessage: string | null;
  servingConnectionId: number | null;
  servingReportWatermark: number | null;
}
type Where = Record<string, unknown> & { OR?: Where[] };

const mockRows: ConnectionRow[] = [];
const mockDb = {
  rows: mockRows,
  live: new Map<number, number[]>(),
  reporting: new Set<number>(),
  keys: new Map([
    [7, { externalId: 'key-mine', name: 'Work laptop' }],
    [8, { externalId: 'key-other', name: 'Home desktop' }],
    [9, { externalId: 'key-stranger', name: 'Their desktop' }],
  ]),
};
const mockMatches = (row: ConnectionRow, { OR, ...where }: Where): boolean =>
  (OR === undefined || OR.some((each) => mockMatches(row, each))) &&
  Object.entries(where).every(([field, wanted]) => {
    const value: unknown = Reflect.get(row, field);
    if (typeof wanted !== 'object' || wanted === null) return value === wanted;
    return 'lte' in wanted
      ? value !== null && Number(value) <= Number(wanted.lte)
      : value !== null;
  });

jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/prisma', () => {
  const prisma = {
    mcpConnection: {
      findMany: async ({ where }: { where: Where }) =>
        mockDb.rows
          .filter((row) => mockMatches(row, where))
          .map((row) => ({
            ...row,
            hostApiKey: mockDb.keys.get(row.hostApiKeyId) ?? null,
          })),
      updateMany: async ({ where, data }: { where: Where; data: object }) => {
        const hit = mockDb.rows.filter((row) => mockMatches(row, where));
        for (const row of hit) Object.assign(row, data);
        return { count: hit.length };
      },
    },
    webCoreConnection: {
      findFirst: async (query: {
        where: { userApiKeyId: number };
        orderBy?: { id: string };
      }) => {
        const ids = mockDb.live.get(query.where.userApiKeyId) ?? [];
        const id = query.orderBy?.id === 'desc' ? ids.at(-1) : ids[0];
        if (id === undefined) return null;
        const reports = mockDb.reporting.has(id) && { servingReports: true };
        return {
          id,
          subscriptions: [{ params: { cursor: null, ...reports } }],
        };
      },
    },
    userApiKey: {
      findUnique: async ({ where }: { where: { id: number } }) =>
        mockDb.keys.get(where.id) ?? null,
    },
    $transaction: (work: (tx: unknown) => Promise<unknown>) => work(prisma),
  };
  return { prisma };
});
jest.mock('@/lib/realtime/pg-listener', () => ({}));
jest.mock('@/lib/feature-flags/context', () => ({
  buildBrowserUserFeatureFlagContext: async () => ({}),
}));
jest.mock('@/lib/feature-flags/desktop-cloud-chats', () => ({
  isDesktopCloudChatsEnabledFor: async () => true,
}));
jest.mock('@/lib/capabilities/capability-catalog-service', () => ({
  CLOUD_CUSTOM_SKILL_SOURCE_ID: 'cloud-custom',
  CAPABILITY_CATALOG_AUTH_REQUIRED_SUFFIX: ' (needs an account connection)',
}));

const OLDER = 40;
const NEWER = 41;
const desktop = (
  userApiKeyId: number,
  connectionRowId?: number,
): WebCoreSession['auth'] => ({
  kind: 'desktop-key',
  userApiKeyId,
  ...(connectionRowId !== undefined && { connectionRowId }),
});

const REPORT =
  WEB_CORE_MCP_HOST_OPERATIONS['core.integration.mcpHostStatus.report'];
type Report = [
  serverId: string,
  state: 'ready' | 'unreachable',
  extra?: object,
];
async function report(
  servers: Report[],
  auth = desktop(7, OLDER),
): Promise<unknown> {
  return REPORT.handle({
    session: { ...webCoreTestSession(1), auth },
    params: {
      servers: servers.map(([serverId, state, extra]) => ({
        serverId,
        configId: 'default',
        state,
        ...extra,
      })),
    },
  });
}

async function offer(serverId: string, servedBy = true) {
  const row = mockDb.rows.find(
    (each) => each.serverKey === `desktop:key-mine:${serverId}`,
  );
  const serving = await desktopServingByConnection(1);
  const [entry] = capabilityEntries(
    {
      collections: [],
      skills: [],
      plugins: [],
      mcpServers: [
        {
          serverId: row?.serverKey ?? serverId,
          configId: 'default',
          serverName: 'Files',
          configName: 'default',
          description: '',
          transport: 'http',
          connectionState: 'connected',
          ...desktopCatalogState(serving.get(row?.externalId ?? '')),
        },
      ],
    },
    '2026-11-13T00:00:00.000Z',
    ...(servedBy ? [{ servedBy }] : []),
  );
  const { availability, content } = CatalogEntrySchema.parse(entry);
  return { availability, content };
}
const available = { availability: 'available' };
const withheld = {
  availability: 'incompatible',
  content: { connectionState: 'desktop_only' },
};

beforeEach(() => {
  mockDb.rows = (
    [
      [10, 'key-mine:fs', 7],
      [11, 'key-mine:git', 7],
      [20, 'key-other:fs', 8],
      [21, 'key-other:only-there', 8],
      [30, 'key-stranger:fs', 9],
    ] as const
  ).map(([id, server, hostApiKeyId]) => ({
    id,
    externalId: `00000000-0000-4000-8000-0000000000${id}`,
    userId: hostApiKeyId === 9 ? 2 : 1,
    kind: 'DESKTOP',
    serverKey: `desktop:${server}`,
    configId: 'default',
    hostApiKeyId,
    servingState: null,
    servingCause: null,
    servingMessage: null,
    servingConnectionId: null,
    servingReportWatermark: null,
  }));
  mockDb.live = new Map([
    [7, [OLDER]],
    [8, [50]],
  ]);
  mockDb.reporting = new Set([OLDER, NEWER]);
});

it('offers a desktop’s server only while the connection that reported it ready is current', async () => {
  const servedBy = {
    kind: 'desktop',
    hostId: 'key-mine',
    label: 'Work laptop',
  };
  const unknown = {
    ...withheld,
    content: { servedBy: { ...servedBy, serving: 'unknown' } },
  };
  expect(await offer('fs')).toMatchObject(unknown);
  expect(await offer('unlisted')).toMatchObject(withheld);

  const failure = {
    cause: 'start_failed',
    message: 'The server exited during start-up.',
  };
  expect(
    await report([
      ['fs', 'ready'],
      ['git', 'unreachable', failure],
    ]),
  ).toMatchObject({ servers: 2 });
  expect(await offer('fs')).toMatchObject({
    ...available,
    content: {
      connectionState: 'connected',
      servedBy: { ...servedBy, serving: 'ready' },
    },
  });
  expect(await offer('git')).toMatchObject({
    ...withheld,
    content: { servedBy: { ...servedBy, serving: 'unreachable', ...failure } },
  });
  expect((await desktopServingByConnection(1)).size).toBe(4);

  mockDb.live.set(7, [OLDER, NEWER]);
  expect(await offer('fs')).toMatchObject(unknown);
  mockDb.live.set(7, []);
  expect(await offer('fs')).toMatchObject(unknown);
});

it.each<[string, WebCoreSession['auth'], string]>([
  ['another desktop’s server', desktop(7, OLDER), 'only-there'],
  [
    'another desktop’s server by its key',
    desktop(7, OLDER),
    'desktop:key-other:fs',
  ],
  ['another person’s server', desktop(7, OLDER), 'desktop:key-stranger:fs'],
  ['a server from another desktop', desktop(8, 50), 'git'],
  ['anything from a browser', { kind: 'browser', sessionId: 3 }, 'fs'],
  ['anything without a connection', desktop(7), 'fs'],
])('refuses a report on %s and writes none of it', async (_what, auth, id) => {
  const before = structuredClone(mockDb.rows);
  await expect(
    report(
      [
        ['fs', 'ready'],
        [id, 'ready'],
      ],
      auth,
    ),
  ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
  expect(mockDb.rows).toEqual(before);
});

it('never lets an older connection overwrite a newer one’s report, even once the newer is gone', async () => {
  const late = () => report([['fs', 'ready']], desktop(7, OLDER));
  mockDb.live.set(7, [OLDER, NEWER]);
  expect(await late()).toMatchObject({ servers: 0 });
  await report([['fs', 'unreachable']], desktop(7, NEWER));
  mockDb.live.set(7, [OLDER]);
  expect(await late()).toMatchObject({ servers: 0 });
  for (const row of mockDb.rows) row.servingConnectionId = null;
  expect(await late()).toMatchObject({ servers: 0 });
  expect(mockDb.rows[0]?.servingState).toBe('unreachable');
  expect(await offer('fs')).toMatchObject(withheld);
});

it.each([
  'GET https://mcp.example/sse?token=abc failed',
  'Authorization header rejected',
  'GITHUB_TOKEN=ghp_1234 not accepted',
  'line one\nline two',
])('stores no message that could hold a secret: %j', async (message) => {
  await report([['fs', 'unreachable', { cause: 'refused', message }]]);
  expect(mockDb.rows[0]).toMatchObject({
    servingState: 'unreachable',
    servingCause: 'refused',
    servingMessage: null,
  });
});

it('works with desktops and readers from before reports, and causes from after this version', async () => {
  mockDb.reporting = new Set([NEWER]);
  expect(await offer('fs')).toMatchObject(available);
  const forOldReader = await offer('fs', false);
  expect(forOldReader).toMatchObject(available);
  expect(JSON.stringify(forOldReader)).not.toContain('servedBy');
  mockDb.live.set(7, [OLDER, NEWER]);
  expect(await offer('fs')).toMatchObject(withheld);
  expect(await offer('fs', false)).toMatchObject(withheld);
  mockDb.reporting = new Set();
  mockDb.live.set(7, []);
  expect(await offer('fs')).toMatchObject(withheld);

  mockDb.live.set(7, [OLDER]);
  await report([['fs', 'unreachable']]);
  for (const row of mockDb.rows) row.servingCause = 'something-new';
  expect(await offer('fs')).toMatchObject({
    content: { servedBy: { serving: 'unreachable', cause: 'unknown' } },
  });
});
