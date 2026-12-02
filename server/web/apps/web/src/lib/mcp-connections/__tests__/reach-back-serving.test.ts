/**
 * Reach-back serving state (CAN-6659): a desktop reports whether it can
 * serve each of its servers now, and a cloud chat offers only the ones it
 * can. Pins that only the key serving a connection writes its state, that a
 * report counts only over the desktop's current connection, and that
 * availability fails closed.
 */
interface ConnectionRow {
  id: number;
  externalId: string;
  userId: number;
  kind: 'DESKTOP' | 'CUSTOM';
  serverKey: string;
  configId: string;
  hostApiKeyId: number | null;
  servingState: string | null;
  servingCause: string | null;
  servingMessage: string | null;
  servingReportedAt: Date | null;
  servingConnectionId: number | null;
  servingReportWatermark: number | null;
}

const db = {
  connections: [] as ConnectionRow[],
  /** Each host key's live connections (lease held, stream open), by id. */
  live: new Map<number, number[]>(),
  /** Connections whose request stream was opened with `servingReports`. */
  reporting: new Set<number>(),
  keys: new Map<number, { externalId: string; name: string }>(),
};

type Where = Record<string, unknown>;
const rowMatches = (where: Where, row: ConnectionRow): boolean =>
  (where.id === undefined || row.id === where.id) &&
  (where.userId === undefined || row.userId === where.userId) &&
  (where.kind === undefined || row.kind === where.kind) &&
  (typeof where.hostApiKeyId !== 'number' ||
    row.hostApiKeyId === where.hostApiKeyId) &&
  (where.OR === undefined ||
    (where.OR as Where[]).some((clause) =>
      Object.entries(clause).every(([key, value]) => {
        const field = row[key as keyof ConnectionRow];
        if (value !== null && typeof value === 'object' && 'lte' in value)
          return (
            typeof field === 'number' && field <= (value as { lte: number }).lte
          );
        return field === value;
      }),
    ));

jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/prisma', () => ({
  prisma: {
    mcpConnection: {
      findMany: ({ where }: { where: Where }) =>
        Promise.resolve(
          db.connections
            .filter((row) => rowMatches(where, row))
            .map((row) => ({
              ...row,
              hostApiKey:
                row.hostApiKeyId === null
                  ? null
                  : (db.keys.get(row.hostApiKeyId) ?? null),
            })),
        ),
      updateMany: ({
        where,
        data,
      }: {
        where: Where;
        data: Partial<ConnectionRow>;
      }) => {
        const hit = db.connections.filter((row) => rowMatches(where, row));
        for (const row of hit) Object.assign(row, data);
        return Promise.resolve({ count: hit.length });
      },
    },
    webCoreConnection: {
      findFirst: ({
        where,
        orderBy,
      }: {
        where: { userApiKeyId: number };
        orderBy?: { id: 'desc' };
      }) => {
        const ids = db.live.get(where.userApiKeyId) ?? [];
        if (ids.length === 0) return Promise.resolve(null);
        const id = orderBy?.id === 'desc' ? Math.max(...ids) : ids[0];
        return Promise.resolve({
          id,
          subscriptions: [
            {
              params: db.reporting.has(id)
                ? { cursor: null, servingReports: true }
                : { cursor: null },
            },
          ],
        });
      },
    },
    userApiKey: {
      findUnique: ({ where }: { where: { id: number } }) =>
        Promise.resolve(db.keys.get(where.id) ?? null),
    },
    $transaction: (work: (tx: unknown) => Promise<unknown>) =>
      work(jest.requireMock<{ prisma: unknown }>('@/lib/prisma').prisma),
  },
}));
jest.mock('@/lib/realtime/pg-listener', () => ({
  MCP_HOST_REQUEST_CHANNEL: 'mcp_host_requests',
  setMcpHostRequestHandler: () => undefined,
  ensureRealtimeListener: () => Promise.resolve(),
}));
jest.mock('@/lib/feature-flags/context', () => ({
  buildBrowserUserFeatureFlagContext: () => Promise.resolve({}),
}));
jest.mock('@/lib/feature-flags/mcp-account-connections', () => ({
  isMcpAccountConnectionsEnabledFor: () => Promise.resolve(true),
}));
jest.mock('@/lib/feature-flags/desktop-cloud-chats', () => ({
  isDesktopCloudChatsEnabledFor: () => Promise.resolve(true),
}));
jest.mock('@/lib/capabilities/capability-catalog-service', () => ({
  CLOUD_CUSTOM_SKILL_SOURCE_ID: 'cloud-custom',
  CAPABILITY_CATALOG_AUTH_REQUIRED_SUFFIX: ' (needs an account connection)',
}));

import {
  CORE_INTEGRATION_HOST_GRANT,
  CORE_INTEGRATION_MCP_HOST_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SNAPSHOT_GET_COMPATIBILITY_REVISION,
  CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION,
  CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION,
  CORE_CATALOG_SNAPSHOT_GET_SERVED_BY_REVISION,
  CatalogEntrySchema,
  CatalogSnapshotGetParamsSchema,
  McpHostRequestsParamsSchema,
} from '@canopy/protocol/canopy-core';
import { WEB_CORE_SCHEMA_REVISIONS } from '@/lib/web-core/manifest';
import type { RemoteControlPluginCatalog } from '@canopy/protocol/remote-control/shell';
import { WEB_CORE_MCP_HOST_OPERATIONS } from '@/lib/web-core/mcp-host-requests';
import { capabilityEntries } from '@/lib/web-core/catalogs/entries';
import {
  desktopCatalogState,
  desktopServingByConnection,
} from '../host-requests';

const USER = 1;
const MY_KEY = 7;
const OTHER_KEY = 8;
const MY_CONNECTION = 40;

const row = (
  id: number,
  serverKey: string,
  hostApiKeyId: number,
  userId = USER,
): ConnectionRow => ({
  id,
  externalId: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
  userId,
  kind: 'DESKTOP',
  serverKey,
  configId: 'default',
  hostApiKeyId,
  servingState: null,
  servingCause: null,
  servingMessage: null,
  servingReportedAt: null,
  servingConnectionId: null,
  servingReportWatermark: null,
});

const REPORT =
  WEB_CORE_MCP_HOST_OPERATIONS['core.integration.mcpHostStatus.report'];

/** The report op as a connection with this auth calls it. */
const report = (
  servers: unknown[],
  auth: Record<string, unknown> = {
    kind: 'desktop-key',
    userApiKeyId: MY_KEY,
    connectionRowId: MY_CONNECTION,
  },
): Promise<unknown> =>
  REPORT.handle({
    session: { auth, user: { id: USER } },
    params: { servers },
  } as unknown as Parameters<typeof REPORT.handle>[0]);

const servingOf = (id: number): Partial<ConnectionRow> => {
  const found = db.connections.find((r) => r.id === id);
  if (found === undefined) throw new Error(`no row ${id}`);
  return {
    servingState: found.servingState,
    servingCause: found.servingCause,
    servingMessage: found.servingMessage,
    servingConnectionId: found.servingConnectionId,
  };
};

const UNREPORTED = {
  servingState: null,
  servingCause: null,
  servingMessage: null,
  servingConnectionId: null,
};

beforeEach(() => {
  db.connections = [
    // Rows are keyed `desktop:<host key>:<server>`, as the web records them.
    row(10, 'desktop:key-mine:fs', MY_KEY),
    row(11, 'desktop:key-mine:git', MY_KEY),
    // The same account's other desktop, and another account's desktop.
    row(20, 'desktop:key-other:fs', OTHER_KEY),
    row(21, 'desktop:key-other:only-there', OTHER_KEY),
    row(30, 'desktop:key-stranger:fs', 9, 2),
  ];
  db.live = new Map([
    [MY_KEY, [MY_CONNECTION]],
    [OTHER_KEY, [50]],
  ]);
  // A desktop that reports its servers' serving state.
  db.reporting = new Set([MY_CONNECTION, MY_CONNECTION + 1]);
  db.keys = new Map([
    [MY_KEY, { externalId: 'key-mine', name: 'Work laptop' }],
    [OTHER_KEY, { externalId: 'key-other', name: 'Home desktop' }],
    [9, { externalId: 'key-stranger', name: 'Their desktop' }],
  ]);
});

describe('reach-back serving state (CAN-6659)', () => {
  it('needs core.integration.host, so a browser session is denied before it', () => {
    expect(
      CORE_INTEGRATION_MCP_HOST_INSTRUCTION_DEFINITIONS[
        'core.integration.mcpHostStatus.report'
      ].requiredGrants,
    ).toEqual([CORE_INTEGRATION_HOST_GRANT]);
  });

  it('records a desktop’s report on its own servers, tied to the connection it came over', async () => {
    await expect(
      report([
        { serverId: 'fs', configId: 'default', state: 'ready' },
        {
          serverId: 'git',
          configId: 'default',
          state: 'unreachable',
          cause: 'start_failed',
          message: 'The server exited during start-up.',
        },
      ]),
    ).resolves.toMatchObject({ servers: 2 });
    expect(servingOf(10)).toEqual({
      servingState: 'ready',
      servingCause: null,
      servingMessage: null,
      servingConnectionId: MY_CONNECTION,
    });
    expect(servingOf(11)).toEqual({
      servingState: 'unreachable',
      servingCause: 'start_failed',
      servingMessage: 'The server exited during start-up.',
      servingConnectionId: MY_CONNECTION,
    });
  });

  it('refuses a report naming another desktop’s server, and writes none of it', async () => {
    // The account's other desktop, then another account's: each refused
    // whole, even beside a server of the caller's own.
    // A desktop names servers by its own ids, and the row key comes from the
    // caller's key, so another desktop's row can't be named: not by its full
    // key, nor by a server only that desktop has.
    for (const foreign of [
      'desktop:key-other:fs',
      'only-there',
      'desktop:key-stranger:fs',
    ]) {
      await expect(
        report([
          { serverId: 'fs', configId: 'default', state: 'ready' },
          { serverId: foreign, configId: 'default', state: 'ready' },
        ]),
      ).rejects.toMatchObject({
        payload: {
          kind: 'permission_denied',
          code: 'core.integration.mcpHostConnectionNotOwned',
        },
      });
    }
    for (const id of [10, 20, 21, 30])
      expect(servingOf(id)).toEqual(UNREPORTED);

    // A server no desktop serves is refused the same way.
    await expect(
      report([{ serverId: 'gone', configId: 'default', state: 'ready' }]),
    ).rejects.toMatchObject({
      payload: { code: 'core.integration.mcpHostConnectionNotOwned' },
    });
  });

  it('refuses desktop B naming a server of desktop A, and writes nothing', async () => {
    // Desktop B, on its own live connection, names A's `git` (B has none)
    // and A's full row key.
    for (const serverId of ['git', 'desktop:key-mine:fs']) {
      await expect(
        report([{ serverId, configId: 'default', state: 'ready' }], {
          kind: 'desktop-key',
          userApiKeyId: OTHER_KEY,
          connectionRowId: 50,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'permission_denied',
          code: 'core.integration.mcpHostConnectionNotOwned',
        },
      });
    }
    for (const id of [10, 11, 20, 21])
      expect(servingOf(id)).toEqual(UNREPORTED);
  });

  describe('a superseded connection reports nothing', () => {
    const NEWER = MY_CONNECTION + 1;
    const as = (connectionRowId: number) => ({
      kind: 'desktop-key',
      userApiKeyId: MY_KEY,
      connectionRowId,
    });
    const fs = (state: 'ready' | 'unreachable') => ({
      serverId: 'fs',
      configId: 'default',
      state,
      ...(state === 'unreachable' ? { cause: 'start_failed' } : {}),
    });

    it('drops a report from a connection a newer one has superseded', async () => {
      // The desktop restarted; its old connection hasn't expired yet.
      db.live.set(MY_KEY, [MY_CONNECTION, NEWER]);
      await expect(
        report([fs('ready')], as(MY_CONNECTION)),
      ).resolves.toMatchObject({ servers: 0 });
      expect(servingOf(10)).toEqual(UNREPORTED);
    });

    it('never lets a late ready from the old connection read as fresh once the new one is gone', async () => {
      db.live.set(MY_KEY, [MY_CONNECTION, NEWER]);
      // The current connection says it can't serve the server.
      await report([fs('unreachable')], as(NEWER));
      // The old connection's ready lands late, and is dropped.
      await report([fs('ready')], as(MY_CONNECTION));
      expect(servingOf(10)).toMatchObject({
        servingState: 'unreachable',
        servingConnectionId: NEWER,
      });
      // The new connection's stream goes; the old one is current again.
      db.live.set(MY_KEY, [MY_CONNECTION]);
      const serving = await desktopServingByConnection(USER);
      expect(serving.get(db.connections[0].externalId)).toMatchObject({
        available: false,
      });
    });

    it('never writes over a newer connection’s report, even once that connection is gone', async () => {
      // The newer connection reported, then its stream went.
      Object.assign(db.connections[0], {
        servingState: 'unreachable',
        servingCause: 'start_failed',
        servingReportedAt: new Date(),
        servingConnectionId: NEWER,
        servingReportWatermark: NEWER,
      });
      db.live.set(MY_KEY, [MY_CONNECTION]);
      await expect(
        report([fs('ready')], as(MY_CONNECTION)),
      ).resolves.toMatchObject({ servers: 0 });
      expect(servingOf(10)).toMatchObject({ servingConnectionId: NEWER });
      const serving = await desktopServingByConnection(USER);
      expect(serving.get(db.connections[0].externalId)).toMatchObject({
        available: false,
      });
    });
  });

  it('keeps a superseded connection out after the newer connection is deleted', async () => {
    const NEWER = MY_CONNECTION + 1;
    const fs = (state: 'ready' | 'unreachable') => ({
      serverId: 'fs',
      configId: 'default',
      state,
      ...(state === 'unreachable' ? { cause: 'start_failed' } : {}),
    });
    db.live.set(MY_KEY, [MY_CONNECTION, NEWER]);
    await report([fs('unreachable')], {
      kind: 'desktop-key',
      userApiKeyId: MY_KEY,
      connectionRowId: NEWER,
    });
    // closeWebCoreConnection deletes the newer connection's row, and the
    // foreign key's ON DELETE SET NULL clears servingConnectionId with it.
    db.live.set(MY_KEY, [MY_CONNECTION]);
    db.connections[0].servingConnectionId = null;
    // The old connection, current again, sends its delayed ready.
    await expect(
      report([fs('ready')], {
        kind: 'desktop-key',
        userApiKeyId: MY_KEY,
        connectionRowId: MY_CONNECTION,
      }),
    ).resolves.toMatchObject({ servers: 0 });
    expect(servingOf(10)).toMatchObject({ servingState: 'unreachable' });
    const serving = await desktopServingByConnection(USER);
    expect(serving.get(db.connections[0].externalId)).toMatchObject({
      available: false,
    });
  });

  it('refuses a caller that is not a desktop connection', async () => {
    const server = {
      serverId: 'fs',
      configId: 'default',
      state: 'ready',
    };
    await expect(
      report([server], { kind: 'browser', sessionId: 3 }),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    // A desktop key with no connection behind the request.
    await expect(
      report([server], { kind: 'desktop-key', userApiKeyId: MY_KEY }),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    expect(servingOf(10)).toEqual(UNREPORTED);
  });

  it('keeps no message that looks like a URL, a credential or an environment value', async () => {
    const unsafe = [
      'GET https://mcp.example/sse?token=abc failed',
      'Authorization header rejected',
      'GITHUB_TOKEN=ghp_1234 not accepted',
      'line one\nline two',
    ];
    for (const message of unsafe) {
      await report([
        {
          serverId: 'fs',
          configId: 'default',
          state: 'unreachable',
          cause: 'refused',
          message,
        },
      ]);
      expect(servingOf(10)).toMatchObject({
        servingState: 'unreachable',
        servingCause: 'refused',
        servingMessage: null,
      });
    }
    // The protocol bounds what a desktop may send at all.
    await expect(
      report([
        {
          serverId: 'fs',
          configId: 'default',
          state: 'unreachable',
          message: 'x'.repeat(301),
        },
      ]),
    ).rejects.toBeDefined();
  });

  describe('what the catalog reads', () => {
    const ready = (connectionRowId: number) => ({
      servingState: 'ready',
      servingReportedAt: new Date(),
      servingConnectionId: connectionRowId,
    });

    it('names the desktop serving each server, ready only over its current connection', async () => {
      Object.assign(db.connections[0], ready(MY_CONNECTION));
      const serving = await desktopServingByConnection(USER);
      expect(serving.get(db.connections[0].externalId)).toEqual({
        hostId: 'key-mine',
        label: 'Work laptop',
        serving: 'ready',
        available: true,
      });
      // Never reported, by a desktop that reports: unknown, not available.
      expect(serving.get(db.connections[1].externalId)).toEqual({
        hostId: 'key-mine',
        label: 'Work laptop',
        serving: 'unknown',
        available: false,
      });
      // Only this account's servers.
      expect(
        serving.has(db.connections.find((r) => r.id === 30)?.externalId ?? ''),
      ).toBe(false);
    });

    it('reads a report from an earlier connection of the desktop as unknown', async () => {
      Object.assign(db.connections[0], ready(MY_CONNECTION));
      // The desktop restarted: a newer connection is now its current one,
      // while the old one has not expired yet.
      db.live.set(MY_KEY, [MY_CONNECTION, MY_CONNECTION + 1]);
      const serving = await desktopServingByConnection(USER);
      expect(serving.get(db.connections[0].externalId)).toMatchObject({
        serving: 'unknown',
        available: false,
      });
    });

    it('reads a report as unknown once the desktop’s stream is gone', async () => {
      Object.assign(db.connections[0], ready(MY_CONNECTION));
      db.live.set(MY_KEY, []);
      const serving = await desktopServingByConnection(USER);
      expect(serving.get(db.connections[0].externalId)).toMatchObject({
        serving: 'unknown',
        available: false,
      });
    });

    it('keeps the earlier rule for a desktop that predates reports: available while its stream is open', async () => {
      // The desktop opened its stream without servingReports.
      db.reporting = new Set();
      const online = await desktopServingByConnection(USER);
      expect(online.get(db.connections[0].externalId)).toMatchObject({
        serving: 'unknown',
        available: true,
      });
      // The same desktop with its stream gone.
      db.live.set(MY_KEY, []);
      const offline = await desktopServingByConnection(USER);
      expect(offline.get(db.connections[0].externalId)).toMatchObject({
        available: false,
      });
    });

    it('holds a desktop to reports once its current stream says it sends them', async () => {
      // An earlier connection didn't report; the current one does.
      db.reporting = new Set([MY_CONNECTION + 1]);
      db.live.set(MY_KEY, [MY_CONNECTION, MY_CONNECTION + 1]);
      const serving = await desktopServingByConnection(USER);
      expect(serving.get(db.connections[0].externalId)).toMatchObject({
        available: false,
      });
    });

    it('carries an unreachable server’s cause and message, and an unknown cause as unknown', async () => {
      Object.assign(db.connections[0], {
        ...ready(MY_CONNECTION),
        servingState: 'unreachable',
        servingCause: 'timed_out',
        servingMessage: 'No answer in 10 seconds.',
      });
      Object.assign(db.connections[1], {
        ...ready(MY_CONNECTION),
        servingState: 'unreachable',
        servingCause: 'something-new',
      });
      const serving = await desktopServingByConnection(USER);
      expect(serving.get(db.connections[0].externalId)).toMatchObject({
        serving: 'unreachable',
        cause: 'timed_out',
        message: 'No answer in 10 seconds.',
      });
      expect(serving.get(db.connections[1].externalId)).toMatchObject({
        serving: 'unreachable',
        cause: 'unknown',
      });
    });
  });

  describe('availability fails closed', () => {
    const desktop = { hostId: 'key-mine', label: 'Work laptop' };
    const catalogWith = (
      state: ReturnType<typeof desktopCatalogState>,
    ): RemoteControlPluginCatalog => ({
      collections: [],
      skills: [],
      plugins: [],
      mcpServers: [
        {
          serverId: 'desktop:key-mine:fs',
          configId: 'default',
          serverName: 'Files',
          configName: 'default',
          description: '',
          transport: 'http',
          connectionState: 'connected',
          ...state,
        },
      ],
    });
    // As `core.catalog.snapshot.get` builds it for a revision 3 caller.
    const entryFor = (state: ReturnType<typeof desktopCatalogState>) => {
      const [entry] = capabilityEntries(
        catalogWith(state),
        '2026-11-13T00:00:00.000Z',
        { servedBy: true },
      );
      return CatalogEntrySchema.parse(entry);
    };

    it('offers a server its desktop reported ready, saying which desktop serves it', () => {
      const entry = entryFor(
        desktopCatalogState({ ...desktop, serving: 'ready', available: true }),
      );
      expect(entry.availability).toBe('available');
      expect(entry.content).toMatchObject({
        kind: 'mcp_server',
        connectionState: 'connected',
        servedBy: {
          kind: 'desktop',
          hostId: 'key-mine',
          label: 'Work laptop',
          serving: 'ready',
        },
      });
    });

    it('withholds a server that is unreachable, unreported, stale, or has no desktop', () => {
      for (const serving of [
        {
          ...desktop,
          serving: 'unreachable' as const,
          cause: 'refused' as const,
          available: false,
        },
        { ...desktop, serving: 'unknown' as const, available: false },
        undefined,
      ]) {
        const entry = entryFor(desktopCatalogState(serving));
        expect(entry.availability).toBe('incompatible');
        expect(entry.content).toMatchObject({
          connectionState: 'desktop_only',
        });
      }
    });
  });

  it('offers an online desktop’s server as before when the desktop predates reports', () => {
    const [entry] = capabilityEntries(
      {
        collections: [],
        skills: [],
        plugins: [],
        mcpServers: [
          {
            serverId: 'desktop:key-mine:fs',
            configId: 'default',
            serverName: 'Files',
            configName: 'default',
            description: '',
            transport: 'http',
            connectionState: 'connected',
            ...desktopCatalogState({
              hostId: 'key-mine',
              label: 'Work laptop',
              serving: 'unknown',
              available: true,
            }),
          },
        ],
      },
      '2026-11-13T00:00:00.000Z',
    );
    expect(entry.availability).toBe('available');
    // Only a desktop that says so is held to reports.
    expect(
      McpHostRequestsParamsSchema.safeParse({ servingReports: true }).success,
    ).toBe(true);
    expect(McpHostRequestsParamsSchema.safeParse({}).success).toBe(true);
    expect(
      McpHostRequestsParamsSchema.safeParse({ servingReports: false }).success,
    ).toBe(false);
  });

  describe('servedBy reaches only a caller that asks for revision 3 or later', () => {
    const catalog: RemoteControlPluginCatalog = {
      collections: [],
      skills: [],
      plugins: [],
      mcpServers: [
        {
          serverId: 'desktop:key-mine:fs',
          configId: 'default',
          serverName: 'Files',
          configName: 'default',
          description: '',
          transport: 'http',
          connectionState: 'connected',
          ...desktopCatalogState({
            hostId: 'key-mine',
            label: 'Work laptop',
            serving: 'ready',
            available: true,
          }),
        },
      ],
    };

    it('leaves it out for an older reader, whose strict mcp_server schema has no such field, and still fails closed', () => {
      // A reader before revision 3 sends revision 2 or none.
      const [entry] = capabilityEntries(catalog, '2026-11-13T00:00:00.000Z');
      expect(JSON.stringify(entry)).not.toContain('servedBy');
      expect(entry.availability).toBe('available');
      const [stale] = capabilityEntries(
        {
          ...catalog,
          mcpServers: catalog.mcpServers.map((server) => ({
            ...server,
            ...desktopCatalogState(undefined),
          })),
        },
        '2026-11-13T00:00:00.000Z',
      );
      expect(JSON.stringify(stale)).not.toContain('servedBy');
      expect(stale.availability).toBe('incompatible');
    });

    it('accepts revisions 2 to 7, and the web core advertises one that carries servedBy', () => {
      const params = {
        scope: {},
        kinds: ['mcp_server'],
        includeUnavailable: true,
      };
      // Revision 4 (CAN-6725) carries everything revision 3 does,
      // revision 5 (CAN-6807) adds harness compatibility on top of 4, and
      // revision 6 adds the caller's own-key models on top of 5, and
      // revision 7 (CAN-6924) the hosted capability catalog on top of 6.
      for (const revision of [
        undefined,
        2,
        CORE_CATALOG_SNAPSHOT_GET_SERVED_BY_REVISION,
        4,
        CORE_CATALOG_SNAPSHOT_GET_COMPATIBILITY_REVISION,
        CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION,
        CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION,
      ])
        expect(
          CatalogSnapshotGetParamsSchema.safeParse({
            ...params,
            ...(revision === undefined ? {} : { revision }),
          }).success,
        ).toBe(true);
      expect(
        CatalogSnapshotGetParamsSchema.safeParse({
          ...params,
          revision: CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION + 1,
        }).success,
      ).toBe(false);
      expect(
        WEB_CORE_SCHEMA_REVISIONS['core.catalog.snapshot.get'],
      ).toBeGreaterThanOrEqual(CORE_CATALOG_SNAPSHOT_GET_SERVED_BY_REVISION);
    });
  });
});
