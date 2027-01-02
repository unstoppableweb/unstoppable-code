import { handleProjectDefaults } from '../project-defaults-route';
import { handleRecommendedConnectorCandidates } from '../recommended-connector-candidates-route';
import {
  handleOrganizationRecommendedConnectorProjects,
  handleOrganizationRecommendedConnectorsList,
} from '../recommended-connectors-admin-route';

const ORG = { id: 1, externalId: '00000000-0000-4000-8000-0000000000aa' };
const PROJECT = '00000000-0000-4000-8000-0000000000b1';
const REVIEW = { kind: 'skill', id: '00000000-0000-4000-8000-00000000c001' };
const FOREIGN = { kind: 'skill', id: '00000000-0000-4000-8000-00000000c003' };
const SLACK = { kind: 'recommendedConnector', serverKey: 'slack' };
const [ADMIN, MEMBER, STRANGER, OTHER_ADMIN] = [10, 11, 12, 13];
const SITE = 'http://localhost:3000';

let mockUserId: number | null;
let mockBrand: { id: string } | null;
let mockStore: object;
let mockAdminStore: object;
let mockOutcomes: Map<string, unknown>;
const mockKeys: object[] = [];
let roles: Record<number, string>;

jest.mock('@/lib/feature-flags/context', () => ({
  buildBrowserUserFeatureFlagContext: async () => ({ kind: 'user', key: 'u' }),
}));
jest.mock('@/lib/brand', () => ({
  requireBrandForRequest: async () =>
    mockBrand ?? Response.json({ error: 'Unknown brand' }, { status: 404 }),
}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('../prisma-store', () => ({
  get prismaCapabilitySetupStore() {
    return mockStore;
  },
  createPrismaCapabilitySetupStore: () => mockStore,
}));
jest.mock('../organization-recommended-connectors', () => ({
  ...jest.requireActual<object>('../organization-recommended-connectors'),
  get prismaOrganizationRecommendedConnectorsStore() {
    return mockAdminStore;
  },
  createPrismaOrganizationRecommendedConnectorsStore: () => mockAdminStore,
}));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () =>
    mockUserId === null
      ? { ok: false, response: Response.json({}, { status: 401 }) }
      : {
          ok: true,
          user: {
            id: mockUserId,
            externalId: `ext-${mockUserId}`,
            isAnonymous: false,
          },
        },
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
jest.mock('@/lib/web-core/idempotency', () => ({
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
    const id = [session.principalId, operation.name, key].join(' ');
    if (!mockOutcomes.has(id)) mockOutcomes.set(id, await run({}));
    return mockOutcomes.get(id);
  },
}));

const people = {
  organization: async (externalId: string) =>
    externalId === ORG.externalId ? ORG : null,
  role: async (_organizationId: number, userId: number) =>
    roles[userId] ?? null,
  lockRole: async (_organizationId: number, userId: number) =>
    roles[userId] ?? null,
};
const service = (key: string) => ({
  key,
  name: key,
  logoUrl: null,
  desktopOnly: false,
  available: true,
});
const catalog = {
  listCatalogServers: async () =>
    ['linear-a', 'linear-b', 'slack'].map(service),
  catalogServers: async (_brandId: string, keys: string[]) =>
    keys.filter((key) => key === 'slack' || key === 'linear').map(service),
};

function setupStore() {
  let defaults: {
    items: object[];
    connectorItems: object[];
    recommendedConnectorItems: object[];
    issueTracker?: unknown;
    revision: number;
  } = {
    items: [],
    connectorItems: [],
    recommendedConnectorItems: [],
    revision: 0,
  };
  const skills = [
    { ...REVIEW, name: 'Review', description: null, ownerOrganizationId: 1 },
    { ...FOREIGN, name: 'Foreign', description: null, ownerOrganizationId: 2 },
  ];
  return {
    ...people,
    ...catalog,
    organizationBots: async () => [],
    suggestedBotHides: async () => [],
    readDefaults: async () => defaults,
    writeDefaults: async (
      _organizationId: number,
      written: Omit<typeof defaults, 'revision'>,
      expected: number,
    ) => {
      if (expected !== defaults.revision) return { ok: false };
      defaults = { ...written, revision: expected + 1 };
      return { ok: true, revision: defaults.revision };
    },
    items: async (refs: { id: string }[]) =>
      skills.filter(({ id }) => refs.some((ref) => ref.id === id)),
    ownedItems: async (organizationId: number) =>
      skills.filter((skill) => skill.ownerOrganizationId === organizationId),
    connections: async () => [],
    ownedConnections: async () => [],
    canUseSharedConnections: async () => false,
  };
}

function adminStore() {
  let defaults = { recommendedConnectorItems: [{}].slice(1), revision: 1 };
  const project = {
    id: 101,
    externalId: PROJECT,
    name: 'Alpha',
    state: 'ACTIVE',
    visibility: 'ORGANIZATION',
    purpose: 'PROJECT',
    recommendedConnectorSetup: { added: [], removed: [] },
    capabilitySetupRevision: 0,
  };
  return {
    ...people,
    ...catalog,
    lockOrganizationWrite: async () => undefined,
    deleteDismissals: async () => undefined,
    readDefaults: async () => defaults,
    listProjects: async () => [{ ...project }],
    writeProjectSetup: async (
      projectId: number,
      expected: number,
      recommendedConnectorSetup: typeof project.recommendedConnectorSetup,
    ) => {
      if (
        projectId !== project.id ||
        project.capabilitySetupRevision !== expected
      )
        return false;
      Object.assign(project, {
        recommendedConnectorSetup,
        capabilitySetupRevision: expected + 1,
      });
      return true;
    },
    writeDefaults: async (
      _organizationId: number,
      expected: number,
      items: object[],
    ) => {
      if (defaults.revision !== expected) return false;
      defaults = { recommendedConnectorItems: items, revision: expected + 1 };
      return true;
    },
  };
}

const answer = async (response: Promise<Response>) => {
  const settled = await response;
  return { status: settled.status, body: await settled.json() };
};
const readDefaults = (organizationId = ORG.externalId) =>
  answer(handleProjectDefaults(new Request(`${SITE}/api`), organizationId));
const saveDefaults = (change: object) =>
  answer(
    handleProjectDefaults(
      new Request(`${SITE}/api`, {
        method: 'PUT',
        body: JSON.stringify({ expectedRevision: 0, items: [], ...change }),
        headers: { 'content-type': 'application/json' },
      }),
      ORG.externalId,
    ),
  );
const candidates = (query = '') =>
  answer(
    handleRecommendedConnectorCandidates(new Request(`${SITE}/api${query}`), {
      kind: 'organization',
      organizationId: ORG.externalId,
    }),
  );
const listConnectors = (query = '') =>
  answer(
    handleOrganizationRecommendedConnectorsList(
      new Request(`${SITE}/api${query}`),
      ORG.externalId,
    ),
  );
const IN_PROJECT = {
  changes: [{ projectId: PROJECT, recommend: true, recommending: false }],
};
const updateConnectors = (change: object, origin: string | null = SITE) =>
  answer(
    handleOrganizationRecommendedConnectorProjects(
      new Request(`${SITE}/api`, {
        method: 'POST',
        body: JSON.stringify({
          serverKey: 'linear',
          everyProject: false,
          expectedEveryProject: false,
          changes: [],
          idempotencyKey: 'key',
          ...change,
        }),
        headers: {
          'content-type': 'application/json',
          host: 'localhost:3000',
          ...(origin === null ? {} : { origin }),
        },
      }),
      ORG.externalId,
    ),
  );
const CHANGED = {
  status: 409,
  body: { code: 'core.catalog.recommendedConnectors.changed' },
};

beforeEach(() => {
  mockUserId = ADMIN;
  mockBrand = { id: 'test-brand' };
  mockStore = setupStore();
  mockAdminStore = adminStore();
  mockOutcomes = new Map();
  mockKeys.length = 0;
  roles = { [ADMIN]: 'ADMIN', [OTHER_ADMIN]: 'ADMIN', [MEMBER]: 'MEMBER' };
});

test.each([
  [
    'project defaults',
    readDefaults,
    () => saveDefaults({ idempotencyKey: 'k' }),
  ],
  ['connector candidates', candidates, candidates],
  [
    'recommended connectors',
    listConnectors,
    () => updateConnectors(IN_PROJECT),
  ],
])(
  '%s refuse the signed out, strangers, members who change them, and an unknown brand',
  async (name, read, change) => {
    const statuses = async () => [
      (await read()).status,
      (await change()).status,
    ];
    mockUserId = null;
    expect(await statuses()).toEqual([401, 401]);
    mockUserId = STRANGER;
    expect(await statuses()).toEqual([404, 404]);
    mockUserId = MEMBER;
    expect(await statuses()).toEqual([
      name === 'project defaults' ? 200 : 403,
      403,
    ]);
    mockUserId = ADMIN;
    mockBrand = null;
    expect(await statuses()).toEqual([404, 404]);
    expect(mockOutcomes.size).toBe(0);
  },
);

test('members read the project defaults of their own organization only', async () => {
  mockUserId = MEMBER;
  const { body } = await readDefaults();
  expect(body).toMatchObject({
    organizationId: ORG.externalId,
    revision: 0,
    canEdit: false,
    candidates: [{ ref: REVIEW }],
  });
  expect(body.candidates).toHaveLength(1);
  const unknown = '00000000-0000-4000-8000-0000000000ff';
  expect((await readDefaults(unknown)).status).toBe(404);
});

test('an admin saves project defaults once per key, and never over a newer save', async () => {
  const save = { items: [REVIEW], idempotencyKey: 'k1' };
  const saved = {
    status: 200,
    body: { revision: 1, items: [{ ref: REVIEW, available: true }] },
  };
  expect(await saveDefaults(save)).toMatchObject(saved);
  expect(mockKeys).toEqual([
    {
      principal: 'user:ext-10',
      name: 'core.catalog.organizationDefaults.update',
      key: 'k1',
      params: {
        organizationId: ORG.externalId,
        expectedRevision: 0,
        items: [REVIEW],
      },
    },
  ]);
  expect(await saveDefaults(save)).toMatchObject(saved);
  const conflict = { status: 409, body: { code: 'revision_conflict' } };
  expect(await saveDefaults({ idempotencyKey: 'k2' })).toMatchObject(conflict);
  mockUserId = OTHER_ADMIN;
  expect(await saveDefaults(save)).toMatchObject(conflict);
});

test('project defaults keep recommended connectors when an older app saves without them', async () => {
  const kept = {
    status: 200,
    body: { recommendedConnectors: { items: [{ ref: SLACK }] } },
  };
  expect(
    await saveDefaults({
      recommendedConnectors: [SLACK, SLACK],
      idempotencyKey: 'new',
    }),
  ).toMatchObject(kept);
  expect(
    await saveDefaults({ expectedRevision: 1, idempotencyKey: 'old' }),
  ).toMatchObject(kept);
  expect(await readDefaults()).toMatchObject(kept);
});

test('an admin sets the default issue tracker, which a member only reads', async () => {
  const issueTracker = { providerId: 'acme-tracker', site: 'one.acme.example' };
  expect(
    await saveDefaults({ issueTracker, idempotencyKey: 'admin' }),
  ).toMatchObject({ status: 200, body: { revision: 1, issueTracker } });
  mockUserId = MEMBER;
  expect(
    await saveDefaults({
      expectedRevision: 1,
      issueTracker: null,
      idempotencyKey: 'member',
    }),
  ).toMatchObject({ status: 403 });
  expect(await readDefaults()).toMatchObject({
    body: { revision: 1, canEdit: false, issueTracker },
  });
});

test('project defaults refuse another organization’s skill, an unknown connector and a save without a key', async () => {
  const invalid = { status: 400, body: { code: 'invalid_item' } };
  expect(
    await saveDefaults({ items: [FOREIGN], idempotencyKey: 'a' }),
  ).toMatchObject(invalid);
  expect(
    await saveDefaults({
      recommendedConnectors: [{ ...SLACK, serverKey: 'missing' }],
      idempotencyKey: 'b',
    }),
  ).toMatchObject(invalid);
  expect((await saveDefaults({})).status).toBe(400);
  expect((await readDefaults()).body.revision).toBe(0);
});

test('an admin searches connector candidates page by page', async () => {
  const first = await candidates('?query=LiNeAr&limit=1');
  expect(first).toMatchObject({
    status: 200,
    body: { items: [{ ref: { serverKey: 'linear-a' } }] },
  });
  const cursor = encodeURIComponent(first.body.nextCursor);
  expect(
    await candidates(`?query=LiNeAr&limit=1&cursor=${cursor}`),
  ).toMatchObject({
    body: { items: [{ ref: { serverKey: 'linear-b' } }], nextCursor: null },
  });
  expect((await candidates('?limit=51')).status).toBe(400);
  expect((await candidates('?cursor=bad-offset')).status).toBe(400);
});

test('an admin recommends a connector in a project once per key, finds it, and removes it everywhere', async () => {
  const inAlpha = {
    serverKey: 'linear',
    organizationDefault: false,
    projects: [{ id: PROJECT, name: 'Alpha' }],
  };
  const added = { status: 200, body: { item: inAlpha } };
  expect(await updateConnectors(IN_PROJECT)).toMatchObject(added);
  expect(mockKeys).toEqual([
    {
      principal: 'user:ext-10',
      name: 'core.catalog.recommendedConnectors.projects.update',
      key: 'key',
      params: {
        organizationId: ORG.externalId,
        brandId: 'test-brand',
        serverKey: 'linear',
        everyProject: false,
        expectedEveryProject: false,
        ...IN_PROJECT,
      },
    },
  ]);
  expect(await updateConnectors(IN_PROJECT)).toMatchObject(added);
  expect(
    await updateConnectors({ ...IN_PROJECT, idempotencyKey: 'late' }),
  ).toMatchObject(CHANGED);

  for (const query of ['?query=lin', '?serverKey=linear&projectsCursor=0'])
    expect(await listConnectors(query)).toMatchObject({
      status: 200,
      body: { items: [inAlpha] },
    });
  expect((await listConnectors('?query=slack')).body.items).toEqual([]);
  for (const query of [
    '?projectsCursor=0',
    '?serverKey=linear&projectsCursor=bad',
    '?serverKey=linear&query=lin',
  ])
    expect((await listConnectors(query)).status).toBe(400);

  const removal = { removeEverywhere: true, idempotencyKey: 'remove' };
  expect(await updateConnectors(removal)).toMatchObject(CHANGED);
  const [item] = (await listConnectors()).body.items;
  expect(
    await updateConnectors({
      ...removal,
      expectedAffectedProjectsFingerprint: item.affectedProjectsFingerprint,
    }),
  ).toEqual({ status: 200, body: { item: null } });

  roles[ADMIN] = 'MEMBER';
  expect((await updateConnectors(IN_PROJECT)).status).toBe(403);
});

test('an admin recommends a connector in every project they were shown', async () => {
  const everywhere = {
    everyProject: true,
    applyEveryVisibleProject: true,
  };
  expect(
    await updateConnectors({
      ...everywhere,
      expectedVisibleProjectsFingerprint: 'stale',
    }),
  ).toMatchObject(CHANGED);
  const { visibleProjectsFingerprint } = (await listConnectors()).body;
  expect(
    await updateConnectors({
      ...everywhere,
      expectedVisibleProjectsFingerprint: visibleProjectsFingerprint,
    }),
  ).toMatchObject({
    status: 200,
    body: { item: { organizationDefault: true, projectCount: 1 } },
  });
});

test.each([
  [
    'a connector the brand does not offer',
    { serverKey: 'missing', everyProject: true },
    { code: 'core.catalog.recommendedConnectors.invalidServer' },
  ],
  ['a change without a key', { idempotencyKey: undefined }, {}],
  [
    'everywhere and nowhere at once',
    { everyProject: true, removeEverywhere: true },
    {},
  ],
])('recommended connectors refuse %s', async (_what, change, body) => {
  expect(await updateConnectors(change)).toMatchObject({ status: 400, body });
});

test('recommended connectors change only from this site or an allowed client', async () => {
  for (const origin of [null, 'null', 'https://evil.test'])
    expect((await updateConnectors(IN_PROJECT, origin)).status).toBe(403);
  expect((await listConnectors()).body.items).toEqual([]);
  const configured = process.env.BETTER_AUTH_URL;
  process.env.BETTER_AUTH_URL = 'https://client.split.test';
  try {
    expect(
      (await updateConnectors(IN_PROJECT, 'https://client.split.test')).status,
    ).toBe(200);
  } finally {
    if (configured === undefined) delete process.env.BETTER_AUTH_URL;
    else process.env.BETTER_AUTH_URL = configured;
  }
});
