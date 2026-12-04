/**
 * Two cloud reads move onto the web core (CAN-6924).
 *
 * `core.catalog.snapshot.get` revision 7 answers `capabilityCatalog`, exactly
 * the body `GET /api/cloud/capabilities/catalog` sends, from the route's own
 * loader; earlier revisions never carry it. The browser's capability catalog
 * loads read it over the page's connection where served, and the route
 * without one or below revision 7.
 *
 * `core.chat.turn.authors.get` answers what `GET /api/cloud/chats/:chatId/
 * turn-authors` does, under the same VIEW check, for an owner and a
 * recipient; anyone else reads not_found. The browser's author lookup reads
 * it where served, and the route otherwise.
 */
jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));
// The cloud surface gate every `/api/cloud` route passes first: open.
jest.mock('@/lib/agentic-core/config', () => ({
  ...jest.requireActual('@/lib/agentic-core/config'),
  isAgenticCoreEnabledByDeployment: () => true,
}));
jest.mock('@/lib/feature-flags/cloud', () => ({
  isCloudAgentsEnabledForBrowserUser: async () => true,
  resolveCloudSurface: async () => 'available',
}));
const mockRouteUser = { id: 7, isAnonymous: false };
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () => ({ ok: true, user: mockRouteUser }),
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));

/** The recorded attributions, by request id as Core received it. */
const mockAttributions: { clientRequestId: string; actor: number }[] = [];
const MEMBERS = new Map([
  [7, { externalId: 'user-ext-7', name: 'Owner', image: null }],
  [8, { externalId: 'user-ext-8', name: 'Member', image: 'https://img/8' }],
]);
jest.mock('@/lib/prisma', () => ({
  prisma: {
    sharedContainerTurnAttribution: {
      findMany: async (args: {
        where: { clientRequestId?: { in: string[] } };
      }) =>
        mockAttributions
          .filter(
            (row) =>
              args.where.clientRequestId?.in.includes(
                row.clientRequestId.toLowerCase(),
              ) ?? true,
          )
          .map((row) => ({
            clientRequestId: row.clientRequestId,
            actorUser: MEMBERS.get(row.actor),
          })),
    },
  },
}));

const CHAT = '66666666-6666-4666-8666-666666666666';
/** Who may view the chat: its owner (7) and a recipient (8). */
const VIEWERS = new Set([7, 8]);
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  resolveCloudChatAccess: async (user: { id: number }, chatId: string) =>
    chatId.toLowerCase() === CHAT && VIEWERS.has(user.id)
      ? {
          chat: { chatId: CHAT },
          actor: {
            capabilities: user.id === 7 ? ['VIEW', 'PROMPT'] : ['VIEW'],
          },
        }
      : null,
}));

const CAPABILITY_BODY = {
  version: 3,
  marketplacesEnabled: true,
  catalog: {
    collections: [],
    skills: [
      {
        sourceId: 'builtin:app',
        skillName: 'review',
        name: 'Review',
        description: 'Reviews a change',
      },
    ],
    plugins: [],
    mcpServers: [],
  },
};
/** A project the caller owns, whose catalog differs from the unscoped one. */
const WORKSPACE = '44444444-4444-4444-8444-444444444444';
/** A project the caller can't see. */
const HIDDEN = '55555555-5555-4555-8555-555555555555';
const SCOPED_BODY = {
  ...CAPABILITY_BODY,
  marketplacesEnabled: false,
  catalog: { ...CAPABILITY_BODY.catalog, skills: [] },
};
/** The unscoped catalog the loader reads; a row may replace it. */
let mockUnscopedBody: unknown = CAPABILITY_BODY;
/** The route's loader for a workspace, or none: its body or its 404. */
function catalogFor(workspaceId: string | null): unknown {
  if (workspaceId === HIDDEN)
    return Response.json({ error: 'workspace not found' }, { status: 404 });
  return workspaceId === WORKSPACE ? SCOPED_BODY : mockUnscopedBody;
}
jest.mock('@/lib/cloud/read-responses/capability-catalog', () => ({
  loadCloudCapabilityCatalog: async (request: Request) =>
    catalogFor(new URL(request.url).searchParams.get('workspaceId')),
}));

/** The routes the browser calls, by path; the web core path calls none. */
const routeCalls: string[] = [];
jest.mock('@/lib/backend-api/base', () => ({
  fetchBackendUrl: async (path: string): Promise<Response> => {
    routeCalls.push(path);
    if (path.startsWith('/cloud/capabilities/catalog')) {
      // The route serializes what its loader answers for the query's project.
      const read = catalogFor(
        new URL(`https://canopy.test${path}`).searchParams.get('workspaceId'),
      );
      return read instanceof Response ? read : Response.json(read);
    }
    const [, chatId] =
      /^\/cloud\/chats\/([^/]+)\/turn-authors/.exec(path) ?? [];
    return turnAuthorsRoute(new Request(`https://canopy.test/api${path}`), {
      params: Promise.resolve({ chatId }),
    });
  },
}));

import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import {
  CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION,
  CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION,
  CORE_CHAT_TURN_AUTHOR_QUERY_DEFINITIONS,
  CatalogSnapshotGetResultSchema,
  CoreChatTurnAuthorsGetResultSchema,
} from '@canopy/protocol/canopy-core';
import { GET as turnAuthorsRoute } from '@/app/api/cloud/chats/[chatId]/turn-authors/route';
import { fetchTurnAuthors } from '@/components/chat/shared-chat-author-context';
import {
  fetchCloudCapabilityCatalog,
  setCloudCapabilityCatalogWebCore,
} from '@/lib/cloud-client/cloud-capability-catalog';
import { WEB_CORE_CATALOG_HANDLERS } from '@/lib/web-core/catalogs/operations';
import { WEB_CORE_CHAT_TURN_AUTHOR_OPERATIONS } from '@/lib/web-core/chat-turn-authors';
import {
  WEB_CORE_HANDLERS,
  WEB_CORE_SCHEMA_REVISIONS,
} from '@/lib/web-core/manifest';
import { WebCoreError } from '@/lib/web-core/operations';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { outcome, webCoreTestSession } from './outcome';

const snapshot = WEB_CORE_CATALOG_HANDLERS['core.catalog.snapshot.get'];
const authors =
  WEB_CORE_CHAT_TURN_AUTHOR_OPERATIONS['core.chat.turn.authors.get'];
const OWNER = webCoreTestSession(7);
const RECIPIENT = webCoreTestSession(8);
const STRANGER = webCoreTestSession(9);

const MINE = '00000000-0000-4000-8000-0000000000f1';
const THEIRS = '00000000-0000-4000-8000-0000000000f2';
const UNKNOWN = '00000000-0000-4000-8000-0000000000f3';

const owners: WebCoreConnection[] = [];

/** The real browser connection to a test core serving the web core's handlers. */
async function open({
  catalogRevision = CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION,
  servesAuthors = true,
  online = true,
} = {}): Promise<WebCoreConnection> {
  const core = new FakeLeaseCore();
  const served =
    (method: string) => async (params: Record<string, unknown>) => {
      try {
        return await WEB_CORE_HANDLERS[method].handle({
          session: RECIPIENT,
          params,
        });
      } catch (error) {
        if (error instanceof WebCoreError)
          throw new CanonicalCoreError(error.payload);
        throw error;
      }
    };
  const methods = [
    'core.catalog.snapshot.get',
    ...(servesAuthors ? ['core.chat.turn.authors.get'] : []),
  ];
  const http = createHttpTestServer((server) => {
    core.serve(server, {
      handlers: Object.fromEntries(
        methods.map((method) => [method, served(method)]),
      ),
      initialize: {
        capabilities: {
          operations: [
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            ...methods,
          ],
          events: [],
          streams: [],
          schemaRevisions: { 'core.catalog.snapshot.get': catalogRevision },
        },
        runtime: {
          runtimeId: 'helm-release',
          hostId: 'cluster',
          authorityId: 'web-core-authority',
          profile: 'core+worker',
          daemonEpoch: 'web-core-cursor-1',
          protocolVersions: [1],
          state: 'ready',
          buildVersion: 'test',
        },
      },
    });
    return true;
  });
  const owner = createWebCoreConnection({
    fetch: (path, init) => http.fetch(`/api${path}`, init),
  });
  owners.push(owner);
  if (!online) return owner;
  await new Promise<void>((resolve) => {
    if (owner.getSnapshot().state === 'online') return resolve();
    const stop = owner.subscribe(() => {
      if (owner.getSnapshot().state !== 'online') return;
      stop();
      resolve();
    });
  });
  return owner;
}

beforeEach(() => {
  routeCalls.length = 0;
  mockUnscopedBody = CAPABILITY_BODY;
  mockAttributions.splice(0);
  mockAttributions.push(
    { clientRequestId: MINE, actor: 7 },
    // Owner turns keep the casing Core received.
    { clientRequestId: THEIRS.toUpperCase(), actor: 8 },
  );
});

afterEach(async () => {
  setCloudCapabilityCatalogWebCore(null);
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

it('advertises core.catalog.marketplace.sync revision 2, its plugin audits (CAN-6924)', () => {
  expect(WEB_CORE_SCHEMA_REVISIONS['core.catalog.marketplace.sync']).toBe(2);
});

describe('core.catalog.snapshot.get revision 7 (CAN-6924)', () => {
  it('is what the web core advertises', () => {
    expect(WEB_CORE_SCHEMA_REVISIONS['core.catalog.snapshot.get']).toBe(
      CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION,
    );
  });

  const read = (scope: Record<string, string>) =>
    snapshot.handle({
      session: OWNER,
      params: {
        scope,
        kinds: ['collection'],
        includeUnavailable: true,
        revision: CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION,
      },
    });

  it.each([
    [{}, CAPABILITY_BODY],
    [{ workspaceId: WORKSPACE }, SCOPED_BODY],
  ])(
    "answers the route's body for %j as capabilityCatalog",
    async (scope, body) => {
      const result = CatalogSnapshotGetResultSchema.parse(await read(scope));
      expect(result.capabilityCatalog).toEqual(body);
    },
  );

  it('carries a catalog whose rows pass any per-value bound', async () => {
    // One unified row past 32 KiB, as a plugin's member inventory can be.
    mockUnscopedBody = {
      ...CAPABILITY_BODY,
      catalog: {
        ...CAPABILITY_BODY.catalog,
        entries: [{ name: 'big', description: 'x'.repeat(40 * 1024) }],
      },
    };
    const result = CatalogSnapshotGetResultSchema.parse(await read({}));
    expect(result.capabilityCatalog).toEqual(mockUnscopedBody);
  });

  it('changes the revision with the catalog alone', async () => {
    const before = CatalogSnapshotGetResultSchema.parse(await read({}));
    mockUnscopedBody = { ...CAPABILITY_BODY, marketplacesEnabled: false };
    const after = CatalogSnapshotGetResultSchema.parse(await read({}));
    expect(after.entries).toEqual(before.entries);
    expect(after.revision).not.toBe(before.revision);
  });

  it('carries it at no earlier revision, nor without a capability kind', async () => {
    for (const params of [
      {
        scope: {},
        kinds: ['skill'],
        includeUnavailable: true,
        revision: CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION,
      },
      { scope: {}, kinds: ['skill'], includeUnavailable: true },
    ])
      expect(
        await snapshot.handle({ session: OWNER, params }),
      ).not.toHaveProperty('capabilityCatalog');
  });

  it("refuses a project the caller can't see, as the route's 404", async () => {
    await expect(
      outcome(
        snapshot.handle({
          session: OWNER,
          params: {
            scope: { workspaceId: HIDDEN },
            kinds: ['collection'],
            includeUnavailable: true,
            revision: CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION,
          },
        }),
      ),
    ).resolves.toMatchObject({ ok: false, error: { kind: 'not_found' } });
  });
});

describe("the browser's capability catalog over its connection (CAN-6924)", () => {
  it.each([
    [undefined, CAPABILITY_BODY],
    [WORKSPACE, SCOPED_BODY],
  ])(
    'reads what the route reads for workspace %s, with no route called',
    async (workspaceId, body) => {
      const options = {
        forceRefresh: true,
        ...(workspaceId === undefined ? {} : { workspaceId }),
      };
      const viaRoute = await fetchCloudCapabilityCatalog({
        scope: 'route',
        ...options,
      });
      expect(viaRoute?.marketplacesEnabled).toBe(body.marketplacesEnabled);
      expect(routeCalls).toHaveLength(1);
      routeCalls.length = 0;
      setCloudCapabilityCatalogWebCore(await open());
      await expect(
        fetchCloudCapabilityCatalog({ scope: 'web-core', ...options }),
      ).resolves.toEqual(viaRoute);
      expect(routeCalls).toEqual([]);
    },
  );

  it('reads the route when the read is refused, as a hidden project is', async () => {
    setCloudCapabilityCatalogWebCore(await open());
    await expect(
      fetchCloudCapabilityCatalog({
        scope: 'refused',
        workspaceId: HIDDEN,
        forceRefresh: true,
      }),
    ).resolves.toBeNull();
    expect(routeCalls).toEqual([
      `/cloud/capabilities/catalog?workspaceId=${HIDDEN}`,
    ]);
  });

  it('keeps the route below revision 7, and once the cleanup clears the connection', async () => {
    setCloudCapabilityCatalogWebCore(
      await open({
        catalogRevision: CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION,
      }),
    );
    await fetchCloudCapabilityCatalog({ scope: 'older', forceRefresh: true });
    expect(routeCalls).toHaveLength(1);
    setCloudCapabilityCatalogWebCore(await open());
    // chat-page's cleanup: unmount, or a new connection for another account.
    setCloudCapabilityCatalogWebCore(null);
    await fetchCloudCapabilityCatalog({ scope: 'cleared', forceRefresh: true });
    expect(routeCalls).toHaveLength(2);
  });

  it('takes the route at once while the connection is not online, never waiting for it', async () => {
    const connecting = await open({ online: false });
    expect(connecting.getSnapshot().state).not.toBe('online');
    setCloudCapabilityCatalogWebCore(connecting);
    await expect(
      fetchCloudCapabilityCatalog({ scope: 'connecting', forceRefresh: true }),
    ).resolves.not.toBeNull();
    expect(routeCalls).toEqual(['/cloud/capabilities/catalog']);
  });
});

describe('core.chat.turn.authors.get (CAN-6924)', () => {
  const params = { chatId: CHAT, clientRequestIds: [MINE, THEIRS, UNKNOWN] };

  it.each([
    ['its owner', OWNER, 7],
    ['a recipient', RECIPIENT, 8],
  ])('answers %s what the route answers', async (_who, session, userId) => {
    const result = CoreChatTurnAuthorsGetResultSchema.parse(
      await authors.handle({ session, params }),
    );
    expect(result).toEqual({
      authors: {
        [MINE]: { userId: 'user-ext-7', name: 'Owner', image: null },
        [THEIRS]: {
          userId: 'user-ext-8',
          name: 'Member',
          image: 'https://img/8',
        },
      },
    });
    mockRouteUser.id = userId;
    const route = await turnAuthorsRoute(
      new Request(
        `https://canopy.test/api/cloud/chats/${CHAT}/turn-authors?clientRequestId=${params.clientRequestIds.join(',')}`,
      ),
      { params: Promise.resolve({ chatId: CHAT }) },
    );
    mockRouteUser.id = 7;
    expect(await route.json()).toEqual(result);
  });

  it("answers not_found to someone who can't view the chat, as the route's 404", async () => {
    await expect(
      outcome(authors.handle({ session: STRANGER, params })),
    ).resolves.toMatchObject({ ok: false, error: { kind: 'not_found' } });
    await expect(
      outcome(
        authors.handle({
          session: OWNER,
          params: { ...params, chatId: 'not-a-chat' },
        }),
      ),
    ).resolves.toMatchObject({ ok: false, error: { kind: 'not_found' } });
  });

  it('takes 1 to 50 request ids, UUIDs only', () => {
    const { params: schema } =
      CORE_CHAT_TURN_AUTHOR_QUERY_DEFINITIONS['core.chat.turn.authors.get'];
    const ids = (count: number) =>
      Array.from(
        { length: count },
        (_, index) =>
          `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      );
    expect(
      schema.safeParse({ chatId: CHAT, clientRequestIds: ids(50) }).success,
    ).toBe(true);
    for (const clientRequestIds of [[], ids(51), ['not-a-uuid']])
      expect(schema.safeParse({ chatId: CHAT, clientRequestIds }).success).toBe(
        false,
      );
  });
});

describe("the browser's turn author lookup over its connection (CAN-6924)", () => {
  const ids = [MINE, THEIRS, UNKNOWN];

  it('reads what the route answers, with no route called', async () => {
    mockRouteUser.id = 8;
    const viaRoute = await fetchTurnAuthors(null, CHAT, ids);
    mockRouteUser.id = 7;
    expect(routeCalls).toHaveLength(1);
    routeCalls.length = 0;
    await expect(fetchTurnAuthors(await open(), CHAT, ids)).resolves.toEqual(
      viaRoute,
    );
    expect(routeCalls).toEqual([]);
  });

  it('keeps the route where the connection does not serve it', async () => {
    await fetchTurnAuthors(await open({ servesAuthors: false }), CHAT, ids);
    expect(routeCalls).toEqual([
      `/cloud/chats/${CHAT}/turn-authors?clientRequestId=${ids.join(',')}`,
    ]);
  });
});
