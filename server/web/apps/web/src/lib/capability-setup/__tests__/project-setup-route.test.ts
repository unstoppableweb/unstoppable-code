/**
 * The browser's shared project setup panel route (CAN-6239):
 * GET and PUT /api/v1/settings/projects/[projectId]/setup run the project
 * setup service under the same keyed write as
 * core.catalog.projectSetup.update, the operation desktop main calls. A
 * reader without administer access reads with canEdit false and may not save;
 * an administrator's save keys on the web core operation's name, keeps the
 * dismissed recommendations it sends and replays once; a stale revision
 * answers 409 revision_conflict and an addition that is not the
 * organization's 400 invalid_item, the codes the shared panel reloads on; a
 * reader without access gets 404.
 */
jest.mock('server-only', () => ({}));
let mockAccountConnectionsEnabled = true;
jest.mock('@/lib/feature-flags/mcp-account-connections', () => ({
  isMcpAccountConnectionsEnabledFor: async () => mockAccountConnectionsEnabled,
}));
jest.mock('@/lib/feature-flags/context', () => ({
  buildBrowserUserFeatureFlagContext: async () => ({
    kind: 'user',
    key: 'member',
  }),
}));
let mockBrandResolved = true;
jest.mock('@/lib/brand', () => ({
  requireBrandForRequest: async () =>
    mockBrandResolved
      ? { id: 'test-brand' }
      : Response.json({ error: 'Unknown brand' }, { status: 404 }),
}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
const mockStore: { current: unknown } = { current: null };
jest.mock('@/lib/capability-setup/prisma-store', () => ({
  get prismaCapabilitySetupStore() {
    return mockStore.current;
  },
  createPrismaCapabilitySetupStore: () => mockStore.current,
}));
const mockUser: { current: unknown } = { current: null };
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () =>
    mockUser.current
      ? { ok: true, user: mockUser.current }
      : {
          ok: false,
          response: Response.json({ error: 'Unauthorized' }, { status: 401 }),
        },
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
const mockKeys: Array<{
  principal: string;
  name: string;
  key: string;
  params: unknown;
}> = [];
jest.mock('@/lib/web-core/idempotency', () => {
  const outcomes = new Map<string, unknown>();
  return {
    withTransactionalIdempotency: async (
      session: { principalId: string },
      operation: { name: string },
      key: string,
      params: unknown,
      run: (tx: unknown) => Promise<unknown>,
    ) => {
      mockKeys.push({
        principal: session.principalId,
        name: operation.name,
        key,
        params,
      });
      const id = `${session.principalId}\0${operation.name}\0${key}`;
      if (outcomes.has(id)) return outcomes.get(id);
      const outcome = await run({});
      outcomes.set(id, outcome);
      return outcome;
    },
  };
});

import type {
  CapabilitySetupStore,
  OrganizationItemRecord,
  RecommendedConnectorCandidatesStore,
} from '../service';
import { handleRecommendedConnectorCandidates } from '../recommended-connector-candidates-route';
import { handleProjectSetup } from '../project-setup-route';

const ORG = { id: 1, externalId: '00000000-0000-4000-8000-0000000000aa' };
const PROJECT = '00000000-0000-4000-8000-0000000000b1';
const ADMIN = 10;
const MEMBER = 11;
const STRANGER = 12;
const REVIEW = {
  kind: 'skill' as const,
  id: '00000000-0000-4000-8000-00000000c001',
};
const STYLE = {
  kind: 'skill' as const,
  id: '00000000-0000-4000-8000-00000000c002',
};
const FOREIGN = {
  kind: 'skill' as const,
  id: '00000000-0000-4000-8000-00000000c003',
};

function memoryStore(): CapabilitySetupStore &
  RecommendedConnectorCandidatesStore {
  let setup: {
    setup: unknown;
    recommendedConnectorSetup: unknown;
    revision: number;
  } = {
    setup: null,
    recommendedConnectorSetup: { added: [], removed: [] },
    revision: 0,
  };
  const records: OrganizationItemRecord[] = [
    {
      ...REVIEW,
      name: 'Review',
      description: 'Reviews',
      ownerOrganizationId: 1,
    },
    { ...STYLE, name: 'Style', description: null, ownerOrganizationId: 1 },
    { ...FOREIGN, name: 'Foreign', description: null, ownerOrganizationId: 2 },
  ];
  return {
    listCatalogServers: async (brandId) =>
      brandId === 'test-brand'
        ? ['linear-a', 'linear-b', 'slack'].map((key) => ({
            key,
            name: key,
            logoUrl: null,
            desktopOnly: false,
            available: true,
          }))
        : [],
    catalogServers: async (brandId, keys) =>
      brandId === 'test-brand'
        ? keys
            .filter((key) => key === 'slack' || key === 'linear')
            .map((key) => ({
              key,
              name: key,
              logoUrl: null,
              desktopOnly: false,
              available: true,
            }))
        : [],
    organization: async () => ORG,
    role: async (_organizationId, userId) =>
      userId === ADMIN ? 'ADMIN' : userId === MEMBER ? 'MEMBER' : null,
    projectAccess: async (userId, projectId) =>
      userId === STRANGER || projectId !== PROJECT
        ? null
        : {
            trackedWorkspaceId: 100,
            projectExternalId: PROJECT,
            organization: ORG,
            canRead: true,
            canEdit: userId === ADMIN,
          },
    readDefaults: async () => ({
      items: [REVIEW],
      connectorItems: [],
      recommendedConnectorItems: [],
      revision: 3,
    }),
    writeDefaults: async () => ({ ok: false }),
    readProjectSetup: async () => setup,
    writeProjectSetup: async (
      _id,
      next,
      expected,
      recommendedConnectorSetup,
    ) => {
      if (expected !== setup.revision) return { ok: false };
      setup = {
        setup: JSON.parse(JSON.stringify(next)),
        recommendedConnectorSetup,
        revision: expected + 1,
      };
      return { ok: true, revision: setup.revision };
    },
    items: async (refs) =>
      records.filter((record) =>
        refs.some((ref) => ref.kind === record.kind && ref.id === record.id),
      ),
    ownedItems: async (organizationId) =>
      records.filter((record) => record.ownerOrganizationId === organizationId),
    connections: async () => [],
    ownedConnections: async () => [],
    canUseSharedConnections: async () => false,
  };
}

const as = (id: number) => ({
  id,
  externalId: `ext-${id}`,
  isAnonymous: false,
});
const get = (projectId = PROJECT) =>
  handleProjectSetup(
    new Request('https://x.test/api', { method: 'GET' }),
    projectId,
  );
const put = (body: unknown) =>
  handleProjectSetup(
    new Request('https://x.test/api', {
      method: 'PUT',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    }),
    PROJECT,
  );

const DISMISSED = ['marketplacePlugin:github:acme/plugins:lint'];

beforeEach(() => {
  mockBrandResolved = true;
  mockAccountConnectionsEnabled = true;
  mockStore.current = memoryStore();
  mockKeys.length = 0;
});

test('signed out is 401; a reader without access is 404', async () => {
  mockUser.current = null;
  expect((await get()).status).toBe(401);
  mockUser.current = as(STRANGER);
  expect((await get()).status).toBe(404);
});

test('a member reads with canEdit false and may not save', async () => {
  mockUser.current = as(MEMBER);
  const read = await get();
  expect(read.status).toBe(200);
  expect(await read.json()).toMatchObject({
    projectId: PROJECT,
    organizationId: ORG.externalId,
    revision: 0,
    canEdit: false,
    effective: [{ item: { ref: REVIEW }, source: 'organization' }],
  });
  const refused = await put({
    expectedRevision: 0,
    added: [],
    removed: [REVIEW],
    dismissedRecommendations: [],
    idempotencyKey: 'k',
  });
  expect(refused.status).toBe(403);
});

test('an administrator saves under the web core keyed write; a stale revision is 409 revision_conflict', async () => {
  mockUser.current = as(ADMIN);
  const body = {
    expectedRevision: 0,
    added: [STYLE],
    removed: [REVIEW],
    dismissedRecommendations: DISMISSED,
    idempotencyKey: 'k1',
  };
  const saved = await put(body);
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({
    revision: 1,
    removed: [REVIEW],
    dismissedRecommendations: DISMISSED,
    effective: [{ item: { ref: STYLE }, source: 'project' }],
  });
  expect(mockKeys[0]).toEqual({
    principal: 'user:ext-10',
    name: 'core.catalog.projectSetup.update',
    key: 'k1',
    // A save without recommendations keeps the plain params as its digest,
    // so a key committed before them still replays.
    params: {
      projectId: PROJECT,
      expectedRevision: 0,
      added: [STYLE],
      removed: [REVIEW],
      dismissedRecommendations: DISMISSED,
    },
  });
  const replay = await put(body);
  expect((await replay.json()).revision).toBe(1);
  const stale = await put({ ...body, idempotencyKey: 'k2' });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: 'revision_conflict' });
});

test("an addition that is not the organization's is 400 invalid_item; a malformed body is 400", async () => {
  mockUser.current = as(ADMIN);
  const foreign = await put({
    expectedRevision: 0,
    added: [FOREIGN],
    removed: [],
    dismissedRecommendations: [],
    idempotencyKey: 'k3',
  });
  expect(foreign.status).toBe(400);
  expect(await foreign.json()).toMatchObject({ code: 'invalid_item' });
  expect((await put({ expectedRevision: 0, added: [] })).status).toBe(400);
});

test('an unresolved request brand refuses reads and writes', async () => {
  mockUser.current = as(10);
  mockBrandResolved = false;
  expect((await get()).status).toBe(404);
  expect((await put({})).status).toBe(404);
});

test('recommended connectors round-trip separately from the strict capability setup and survive old writers', async () => {
  mockUser.current = as(ADMIN);
  const ref = { kind: 'recommendedConnector', serverKey: 'slack' };
  const body = {
    expectedRevision: 0,
    added: [],
    removed: [],
    dismissedRecommendations: [],
    recommendedConnectors: { added: [ref, ref], removed: [] },
    idempotencyKey: 'route-recommend-project',
  };
  const saved = await put(body);
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({
    recommendedConnectors: {
      added: [{ ref }],
      effective: [{ ref, source: 'project' }],
    },
  });
  expect(await (await get()).json()).toMatchObject({
    recommendedConnectors: { added: [{ ref }] },
  });
  const kept = await put({
    expectedRevision: 1,
    added: [],
    removed: [],
    dismissedRecommendations: [],
    idempotencyKey: 'route-keep-project',
  });
  expect(await kept.json()).toMatchObject({
    recommendedConnectors: { added: [{ ref }] },
  });
  const invalid = await put({
    ...body,
    expectedRevision: 2,
    recommendedConnectors: {
      added: [{ kind: 'recommendedConnector', serverKey: 'missing' }],
      removed: [],
    },
    idempotencyKey: 'route-invalid-project',
  });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ code: 'invalid_item' });
});

const getCandidates = (query = '') =>
  handleRecommendedConnectorCandidates(
    new Request(`https://x.test/api${query}`),
    { kind: 'project', projectId: PROJECT },
  );

test('candidate GET parses search, cursor and limit and rejects invalid queries', async () => {
  mockUser.current = as(ADMIN);
  const first = await getCandidates('?query=LiNeAr&limit=1');
  expect(first.status).toBe(200);
  const page = await first.json();
  expect(page).toMatchObject({
    items: [{ ref: { serverKey: 'linear-a' } }],
    nextCursor: expect.any(String),
  });

  const last = await getCandidates(
    `?query=LiNeAr&limit=1&cursor=${encodeURIComponent(page.nextCursor)}`,
  );
  expect(last.status).toBe(200);
  expect(await last.json()).toMatchObject({
    items: [{ ref: { serverKey: 'linear-b' } }],
    nextCursor: null,
  });
  expect((await getCandidates('?limit=51')).status).toBe(400);
  expect((await getCandidates('?cursor=bad-offset')).status).toBe(400);
});

test('candidate GET refuses signed-out users and unresolved brands', async () => {
  mockUser.current = null;
  expect((await getCandidates()).status).toBe(401);
  mockUser.current = as(ADMIN);
  mockBrandResolved = false;
  const unknownBrand = await getCandidates();
  expect(unknownBrand.status).toBe(404);
  expect(await unknownBrand.json()).toEqual({ error: 'Unknown brand' });
});

test('candidate GET hides inaccessible scopes and refuses non-editors', async () => {
  mockUser.current = as(STRANGER);
  expect((await getCandidates()).status).toBe(404);
  mockUser.current = as(MEMBER);
  const nonEditor = await getCandidates();
  expect(nonEditor.status).toBe(403);
  expect(await nonEditor.json()).toEqual({ error: expect.any(String) });
});

test('candidate GET returns 404 when account connections are disabled', async () => {
  mockUser.current = as(ADMIN);
  mockAccountConnectionsEnabled = false;
  const unavailable = await getCandidates();
  expect(unavailable.status).toBe(404);
  expect(await unavailable.json()).toEqual({ error: 'Not found' });
});
