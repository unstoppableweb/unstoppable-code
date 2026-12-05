/**
 * The browser's Project defaults and organization recommended connectors routes
 * (CAN-6237):
 * GET and PUT /api/v1/settings/organization/[orgId]/project-defaults run the
 * organization defaults service under the same keyed write as
 * core.catalog.organizationDefaults.update, and
 * GET /api/v1/settings/organization/[orgId]/recommended-connectors plus
 * POST /api/v1/settings/organization/[orgId]/recommended-connectors/projects
 * run over the same service and keyed write as
 * core.catalog.recommendedConnectors.organization.list and .projects.update.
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
const mockOrgRecommendedStore: { current: unknown } = { current: null };
jest.mock('@/lib/capability-setup/organization-recommended-connectors', () => {
  const actual = jest.requireActual<object>(
    '@/lib/capability-setup/organization-recommended-connectors',
  );
  return {
    ...actual,
    get prismaOrganizationRecommendedConnectorsStore() {
      return mockOrgRecommendedStore.current;
    },
    createPrismaOrganizationRecommendedConnectorsStore: () =>
      mockOrgRecommendedStore.current,
  };
});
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
import type {
  OrganizationRecommendedConnectorProjectRow,
  OrganizationRecommendedConnectorsStore,
} from '../organization-recommended-connectors';
import { handleRecommendedConnectorCandidates } from '../recommended-connector-candidates-route';
import {
  handleOrganizationRecommendedConnectorProjects,
  handleOrganizationRecommendedConnectorsList,
} from '../recommended-connectors-admin-route';
import { handleProjectDefaults } from '../project-defaults-route';

const ORG = { id: 1, externalId: '00000000-0000-4000-8000-0000000000aa' };
const PROJECT_A = '00000000-0000-4000-8000-0000000000b1';
const PROJECT_B = '00000000-0000-4000-8000-0000000000b2';
const REVIEW = {
  kind: 'skill' as const,
  id: '00000000-0000-4000-8000-00000000c001',
};
const FOREIGN = {
  kind: 'skill' as const,
  id: '00000000-0000-4000-8000-00000000c003',
};

function memoryStore(): CapabilitySetupStore &
  RecommendedConnectorCandidatesStore {
  let defaults: {
    items: unknown;
    connectorItems: unknown;
    recommendedConnectorItems: unknown;
    revision: number;
  } = {
    items: [],
    connectorItems: [],
    recommendedConnectorItems: [],
    revision: 0,
  };
  const records: OrganizationItemRecord[] = [
    {
      ...REVIEW,
      name: 'Review',
      description: 'Reviews',
      ownerOrganizationId: 1,
    },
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
    organization: async (externalId) =>
      externalId === ORG.externalId ? ORG : null,
    role: async (_organizationId, userId) =>
      userId === 10 ? 'ADMIN' : userId === 11 ? 'MEMBER' : null,
    projectAccess: async () => null,
    readDefaults: async () => defaults,
    writeDefaults: async (_organizationId, written, expected) => {
      if (expected !== defaults.revision) return { ok: false };
      defaults = {
        items: JSON.parse(JSON.stringify(written.items)),
        connectorItems: JSON.parse(JSON.stringify(written.connectorItems)),
        recommendedConnectorItems: written.recommendedConnectorItems,
        revision: expected + 1,
      };
      return { ok: true, revision: defaults.revision };
    },
    readProjectSetup: async () => ({
      setup: null,
      recommendedConnectorSetup: { added: [], removed: [] },
      revision: 0,
    }),
    writeProjectSetup: async () => ({ ok: false }),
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

function memoryOrgRecommendedStore(): OrganizationRecommendedConnectorsStore {
  let defaults: { recommendedConnectorItems: unknown; revision: number } = {
    recommendedConnectorItems: [],
    revision: 1,
  };
  const projects: OrganizationRecommendedConnectorProjectRow[] = [
    {
      id: 101,
      externalId: PROJECT_A,
      name: 'Alpha',
      state: 'ACTIVE',
      visibility: 'ORGANIZATION',
      purpose: 'PROJECT',
      recommendedConnectorSetup: { added: [], removed: [] },
      capabilitySetupRevision: 0,
    },
    {
      id: 102,
      externalId: PROJECT_B,
      name: 'Beta',
      state: 'ACTIVE',
      visibility: 'ORGANIZATION',
      purpose: 'PROJECT',
      recommendedConnectorSetup: { added: [], removed: [] },
      capabilitySetupRevision: 0,
    },
  ];
  const roleOf = (userId: number) =>
    userId === 10 ? 'ADMIN' : userId === 11 ? 'MEMBER' : null;
  return {
    organization: async (externalId) =>
      externalId === ORG.externalId ? ORG : null,
    role: async (_organizationId, userId) => roleOf(userId),
    lockRole: async (_organizationId, userId) => roleOf(userId),
    lockOrganizationWrite: async () => undefined,
    readDefaults: async () => defaults,
    listProjects: async () => projects.map((project) => ({ ...project })),
    writeProjectSetup: async (projectId, expectedRevision, setup) => {
      const target = projects.find((project) => project.id === projectId);
      if (!target || target.capabilitySetupRevision !== expectedRevision)
        return false;
      Object.assign(target, {
        recommendedConnectorSetup: setup,
        capabilitySetupRevision: expectedRevision + 1,
      });
      return true;
    },
    writeDefaults: async (_organizationId, expectedRevision, items) => {
      if (defaults.revision !== expectedRevision) return false;
      defaults = {
        recommendedConnectorItems: [...items],
        revision: expectedRevision + 1,
      };
      return true;
    },
    deleteDismissals: async () => undefined,
    catalogServers: async (brandId, keys) =>
      brandId === 'test-brand'
        ? keys
            .filter((key) => key === 'slack' || key === 'linear')
            .map((key) => ({
              key,
              name: key === 'linear' ? 'Linear' : 'Slack',
              logoUrl: null,
              desktopOnly: false,
              available: true,
            }))
        : [],
  };
}

const as = (id: number) => ({
  id,
  externalId: `ext-${id}`,
  isAnonymous: false,
});
const get = () =>
  handleProjectDefaults(
    new Request('https://x.test/api', { method: 'GET' }),
    ORG.externalId,
  );
const put = (body: unknown) =>
  handleProjectDefaults(
    new Request('https://x.test/api', {
      method: 'PUT',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    }),
    ORG.externalId,
  );
const getOrgRecommended = (query = '') =>
  handleOrganizationRecommendedConnectorsList(
    new Request(`https://x.test/api${query}`, { method: 'GET' }),
    ORG.externalId,
  );
const postOrgRecommendedProjects = (
  body: unknown,
  headers: Record<string, string> = {
    'content-type': 'application/json',
    host: 'localhost:3000',
    origin: 'http://localhost:3000',
  },
) =>
  handleOrganizationRecommendedConnectorProjects(
    new Request('http://localhost:3000/api', {
      method: 'POST',
      body: JSON.stringify(body),
      headers,
    }),
    ORG.externalId,
  );

beforeEach(() => {
  mockBrandResolved = true;
  mockAccountConnectionsEnabled = true;
  mockStore.current = memoryStore();
  mockOrgRecommendedStore.current = memoryOrgRecommendedStore();
  mockKeys.length = 0;
});

test('signed out is 401', async () => {
  mockUser.current = null;
  expect((await get()).status).toBe(401);
});

test('a member reads with canEdit false and cannot save', async () => {
  mockUser.current = as(11);
  const read = await get();
  expect(read.status).toBe(200);
  const body = await read.json();
  expect(body).toMatchObject({
    organizationId: ORG.externalId,
    revision: 0,
    canEdit: false,
  });
  expect(
    body.candidates.map((candidate: { ref: unknown }) => candidate.ref),
  ).toEqual([REVIEW]);
  const refused = await put({
    expectedRevision: 0,
    items: [REVIEW],
    idempotencyKey: 'k',
  });
  expect(refused.status).toBe(403);
});

test('an admin saves under the web core keyed write; a stale revision is 409 revision_conflict', async () => {
  mockUser.current = as(10);
  const saved = await put({
    expectedRevision: 0,
    items: [REVIEW],
    idempotencyKey: 'k1',
  });
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({
    revision: 1,
    items: [{ ref: REVIEW, available: true }],
  });
  expect(mockKeys[0]).toEqual({
    principal: 'user:ext-10',
    name: 'core.catalog.organizationDefaults.update',
    key: 'k1',
    // A save without recommendations keeps the plain params as its digest,
    // so a key committed before them still replays.
    params: {
      organizationId: ORG.externalId,
      expectedRevision: 0,
      items: [REVIEW],
    },
  });
  const replay = await put({
    expectedRevision: 0,
    items: [REVIEW],
    idempotencyKey: 'k1',
  });
  expect(replay.status).toBe(200);
  expect((await replay.json()).revision).toBe(1);
  const stale = await put({
    expectedRevision: 0,
    items: [],
    idempotencyKey: 'k2',
  });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: 'revision_conflict' });
});

test("another organization's item is 400 invalid_item; a malformed body is 400", async () => {
  mockUser.current = as(10);
  const foreign = await put({
    expectedRevision: 0,
    items: [FOREIGN],
    idempotencyKey: 'k3',
  });
  expect(foreign.status).toBe(400);
  expect(await foreign.json()).toMatchObject({ code: 'invalid_item' });
  expect((await put({ expectedRevision: 0, items: [] })).status).toBe(400);
});

test('an unknown organization is 404', async () => {
  mockUser.current = as(10);
  const response = await handleProjectDefaults(
    new Request('https://x.test/api'),
    '00000000-0000-4000-8000-0000000000ff',
  );
  expect(response.status).toBe(404);
});

test('an unresolved request brand refuses reads and writes', async () => {
  mockUser.current = as(10);
  mockBrandResolved = false;
  expect((await get()).status).toBe(404);
  expect((await put({})).status).toBe(404);
});

test('recommended connectors round-trip, survive old writers, and reject unknown additions', async () => {
  mockUser.current = as(10);
  const ref = { kind: 'recommendedConnector', serverKey: 'slack' };
  const saved = await put({
    expectedRevision: 0,
    items: [],
    recommendedConnectors: [ref, ref],
    idempotencyKey: 'route-recommend-org',
  });
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({
    recommendedConnectors: { items: [{ ref, available: true }] },
  });
  const read = await get();
  expect(await read.json()).toMatchObject({
    recommendedConnectors: { items: [{ ref }] },
  });
  const kept = await put({
    expectedRevision: 1,
    items: [],
    idempotencyKey: 'route-keep-org',
  });
  expect(await kept.json()).toMatchObject({
    recommendedConnectors: { items: [{ ref }] },
  });
  const invalid = await put({
    expectedRevision: 2,
    items: [],
    recommendedConnectors: [
      { kind: 'recommendedConnector', serverKey: 'missing' },
    ],
    idempotencyKey: 'route-invalid-org',
  });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ code: 'invalid_item' });
});

const getCandidates = (query = '') =>
  handleRecommendedConnectorCandidates(
    new Request(`https://x.test/api${query}`),
    { kind: 'organization', organizationId: ORG.externalId },
  );

test('candidate GET parses search, cursor and limit and rejects invalid queries', async () => {
  mockUser.current = as(10);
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
  mockUser.current = as(10);
  mockBrandResolved = false;
  const unknownBrand = await getCandidates();
  expect(unknownBrand.status).toBe(404);
  expect(await unknownBrand.json()).toEqual({ error: 'Unknown brand' });
});

test('candidate GET hides inaccessible scopes and refuses non-editors', async () => {
  mockUser.current = as(12);
  expect((await getCandidates()).status).toBe(404);
  mockUser.current = as(11);
  const nonEditor = await getCandidates();
  expect(nonEditor.status).toBe(403);
  expect(await nonEditor.json()).toEqual({ error: expect.any(String) });
});

test('candidate GET returns 404 when account connections are disabled', async () => {
  mockUser.current = as(10);
  mockAccountConnectionsEnabled = false;
  const unavailable = await getCandidates();
  expect(unavailable.status).toBe(404);
  expect(await unavailable.json()).toEqual({ error: 'Not found' });
});

test('organization recommended connectors routes manage projects under the web core keyed write', async () => {
  mockUser.current = as(10);
  const initial = await getOrgRecommended();
  expect(initial.status).toBe(200);
  expect(await initial.json()).toEqual({
    organizationId: ORG.externalId,
    items: [],
    organizationDefaultCount: 0,
    nextCursor: null,
    totalCount: 0,
    visibleProjectsFingerprint: expect.any(String),
  });

  const added = await postOrgRecommendedProjects({
    serverKey: 'linear',
    everyProject: false,
    expectedEveryProject: false,
    changes: [{ projectId: PROJECT_A, recommend: true, recommending: false }],
    idempotencyKey: 'org-rec-add-1',
  });
  expect(added.status).toBe(200);
  expect(await added.json()).toMatchObject({
    item: {
      serverKey: 'linear',
      organizationDefault: false,
      projects: [{ id: PROJECT_A, name: 'Alpha' }],
      excludedProjects: [],
    },
  });
  expect(mockKeys[0]).toEqual({
    principal: 'user:ext-10',
    name: 'core.catalog.recommendedConnectors.projects.update',
    key: 'org-rec-add-1',
    params: {
      organizationId: ORG.externalId,
      brandId: 'test-brand',
      serverKey: 'linear',
      everyProject: false,
      expectedEveryProject: false,
      changes: [{ projectId: PROJECT_A, recommend: true, recommending: false }],
    },
  });

  const replay = await postOrgRecommendedProjects({
    serverKey: 'linear',
    everyProject: false,
    expectedEveryProject: false,
    changes: [{ projectId: PROJECT_A, recommend: true, recommending: false }],
    idempotencyKey: 'org-rec-add-1',
  });
  expect(replay.status).toBe(200);

  const stale = await postOrgRecommendedProjects({
    serverKey: 'linear',
    everyProject: false,
    expectedEveryProject: false,
    changes: [{ projectId: PROJECT_A, recommend: true, recommending: false }],
    idempotencyKey: 'org-rec-stale',
  });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({
    code: 'core.catalog.recommendedConnectors.changed',
  });

  const invalid = await postOrgRecommendedProjects({
    serverKey: 'missing',
    everyProject: true,
    expectedEveryProject: false,
    changes: [],
    idempotencyKey: 'org-rec-invalid',
  });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({
    code: 'core.catalog.recommendedConnectors.invalidServer',
  });

  expect(
    (await postOrgRecommendedProjects({ serverKey: 'linear' })).status,
  ).toBe(400);
});

test('organization recommended connectors routes enforce auth, roles, brand, and feature flag', async () => {
  mockUser.current = null;
  expect((await getOrgRecommended()).status).toBe(401);
  expect((await postOrgRecommendedProjects({})).status).toBe(401);

  mockUser.current = as(11);
  expect((await getOrgRecommended()).status).toBe(403);
  expect(
    (
      await postOrgRecommendedProjects({
        serverKey: 'linear',
        everyProject: true,
        expectedEveryProject: false,
        changes: [],
        idempotencyKey: 'member-key',
      })
    ).status,
  ).toBe(403);

  mockUser.current = as(12);
  expect((await getOrgRecommended()).status).toBe(404);

  mockUser.current = as(10);
  mockAccountConnectionsEnabled = false;
  expect((await getOrgRecommended()).status).toBe(404);
  expect((await postOrgRecommendedProjects({})).status).toBe(404);

  mockAccountConnectionsEnabled = true;
  mockBrandResolved = false;
  expect((await getOrgRecommended()).status).toBe(404);
  expect((await postOrgRecommendedProjects({})).status).toBe(404);
});

test('organization recommended connectors POST validates trusted Origin and GET validates serverKey/projectsCursor', async () => {
  mockUser.current = as(10);
  const payload = {
    serverKey: 'linear',
    everyProject: false,
    expectedEveryProject: false,
    changes: [{ projectId: PROJECT_A, recommend: true, recommending: false }],
    idempotencyKey: 'origin-check-1',
  };

  expect(
    (
      await postOrgRecommendedProjects(payload, {
        'content-type': 'application/json',
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await postOrgRecommendedProjects(payload, {
        'content-type': 'application/json',
        origin: 'null',
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await postOrgRecommendedProjects(payload, {
        'content-type': 'application/json',
        origin: 'https://evil.test',
      })
    ).status,
  ).toBe(403);

  const previousAuthUrl = process.env.BETTER_AUTH_URL;
  process.env.BETTER_AUTH_URL = 'https://client.split.test';
  try {
    const splitAllowed = await postOrgRecommendedProjects(payload, {
      'content-type': 'application/json',
      origin: 'https://client.split.test',
    });
    expect(splitAllowed.status).toBe(200);
  } finally {
    if (previousAuthUrl === undefined) delete process.env.BETTER_AUTH_URL;
    else process.env.BETTER_AUTH_URL = previousAuthUrl;
  }

  // Filtered GET returns nextProjectsCursor and rejects invalid cursor combos.
  const filtered = await getOrgRecommended(
    '?serverKey=linear&projectsCursor=0',
  );
  expect(filtered.status).toBe(200);
  expect(await filtered.json()).toMatchObject({
    organizationId: ORG.externalId,
    organizationDefaultCount: 0,
    nextProjectsCursor: null,
    items: [
      { serverKey: 'linear', projects: [{ id: PROJECT_A, name: 'Alpha' }] },
    ],
  });
  expect((await getOrgRecommended('?projectsCursor=0')).status).toBe(400);
  expect(
    (await getOrgRecommended('?serverKey=linear&projectsCursor=bad')).status,
  ).toBe(400);

  // removeEverywhere refuses when an active recommending project is omitted or everyProject is true.
  const staleRemove = await postOrgRecommendedProjects({
    serverKey: 'linear',
    everyProject: false,
    expectedEveryProject: false,
    changes: [],
    removeEverywhere: true,
    idempotencyKey: 'origin-remove-stale',
  });
  expect(staleRemove.status).toBe(409);
  expect(await staleRemove.json()).toMatchObject({
    code: 'core.catalog.recommendedConnectors.changed',
  });
  expect(
    (
      await postOrgRecommendedProjects({
        serverKey: 'linear',
        everyProject: true,
        expectedEveryProject: false,
        changes: [],
        removeEverywhere: true,
        idempotencyKey: 'origin-remove-invalid',
      })
    ).status,
  ).toBe(400);

  // Server-issued fingerprints work over the route and reject stale values with 409 changed.
  const listedBody = (await (
    await getOrgRecommended('?serverKey=linear')
  ).json()) as {
    visibleProjectsFingerprint: string;
    items: Array<{ affectedProjectsFingerprint: string }>;
  };
  expect(
    (
      await postOrgRecommendedProjects({
        serverKey: 'linear',
        everyProject: true,
        expectedEveryProject: false,
        changes: [],
        expectedVisibleProjectsFingerprint: 'stale-visible-fp',
        idempotencyKey: 'origin-visible-stale',
      })
    ).status,
  ).toBe(409);

  const removedByFingerprint = await postOrgRecommendedProjects({
    serverKey: 'linear',
    everyProject: false,
    expectedEveryProject: false,
    changes: [],
    removeEverywhere: true,
    expectedAffectedProjectsFingerprint:
      listedBody.items[0]?.affectedProjectsFingerprint,
    idempotencyKey: 'origin-remove-by-fp',
  });
  expect(removedByFingerprint.status).toBe(200);
  expect(await removedByFingerprint.json()).toEqual({ item: null });

  // Bulk applyEveryVisibleProject and overview query/cursor work over the route.
  const bulkEvery = await postOrgRecommendedProjects({
    serverKey: 'linear',
    everyProject: true,
    expectedEveryProject: false,
    applyEveryVisibleProject: true,
    expectedVisibleProjectsFingerprint: listedBody.visibleProjectsFingerprint,
    changes: [],
    idempotencyKey: 'origin-bulk-every',
  });
  expect(bulkEvery.status).toBe(200);
  expect(await bulkEvery.json()).toMatchObject({
    item: { serverKey: 'linear', organizationDefault: true, projectCount: 2 },
  });

  const queried = await getOrgRecommended('?query=lin');
  expect(queried.status).toBe(200);
  expect(await queried.json()).toMatchObject({
    totalCount: 1,
    nextCursor: null,
    items: [{ serverKey: 'linear' }],
  });
  expect((await getOrgRecommended('?serverKey=linear&query=lin')).status).toBe(
    400,
  );
});
