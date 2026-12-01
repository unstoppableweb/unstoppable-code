/**
 * The browser's Project defaults page route (CAN-6237):
 * GET and PUT /api/v1/settings/organization/[orgId]/project-defaults run the
 * organization defaults service under the same keyed write as
 * core.catalog.organizationDefaults.update, the operation desktop main calls.
 * A member reads with canEdit false and may not save; an admin's save keys on
 * the web core operation's name and replays once; a stale revision answers
 * 409 revision_conflict and another organization's item 400 invalid_item,
 * the codes the shared page reloads on.
 */
jest.mock('server-only', () => ({}));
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

import type { CapabilitySetupStore, OrganizationItemRecord } from '../service';
import { handleProjectDefaults } from '../project-defaults-route';

const ORG = { id: 1, externalId: '00000000-0000-4000-8000-0000000000aa' };
const REVIEW = {
  kind: 'skill' as const,
  id: '00000000-0000-4000-8000-00000000c001',
};
const FOREIGN = {
  kind: 'skill' as const,
  id: '00000000-0000-4000-8000-00000000c003',
};

function memoryStore(): CapabilitySetupStore {
  let defaults: { items: unknown; connectorItems: unknown; revision: number } =
    { items: [], connectorItems: [], revision: 0 };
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
        revision: expected + 1,
      };
      return { ok: true, revision: defaults.revision };
    },
    readProjectSetup: async () => ({ setup: null, revision: 0 }),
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

beforeEach(() => {
  mockStore.current = memoryStore();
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
