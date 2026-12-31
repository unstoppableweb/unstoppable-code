import { PublicationSchema } from '@canopy/protocol/canopy-core';
import {
  DELETE,
  GET,
} from '@/app/api/v1/[brandNamespace]/plans/[planId]/route';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { outcome, webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import { WEB_CORE_PUBLICATION_OPERATIONS } from '@/lib/web-core/publication-operations';

const PLAN_ID = '7b0c3a52-1f7e-4a54-9a59-1f3c9d1e2b40';
const HASH = 'a'.repeat(64);
const AT = new Date('2026-11-10T09:00:00Z');

const mockThread = (clientThreadId: string, count: number) => ({
  clientThreadId,
  status: 'OPEN',
  createdAt: AT,
  anchor: { quote: 'Plan' },
  anchorState: 'MATCHED',
  comments: Array.from({ length: count }, (_, i) => ({
    clientCommentId: `c-${String(i)}`,
    authorKind: 'USER',
    body: 'x'.repeat(4_000),
    createdAt: AT,
    authorUser: { externalId: 'u-1', name: 'Creator' },
  })),
});
const teamPlan = () => ({
  id: 99,
  externalId: PLAN_ID,
  clientLocalPlanId: 'local-plan',
  localRevisionNumber: 3,
  remoteRevisionNumber: 2,
  snapshotHash: HASH,
  ownerType: 'TEAM',
  ownerUserId: null,
  ownerOrganizationTeamId: 20,
  ownerOrganizationId: null,
  createdByUserId: 1,
  ownerOrganizationTeam: {
    externalId: 'team-ext',
    organizationId: 10,
    organization: { externalId: 'org-ext' },
  },
  ownerOrganization: null,
  createdAt: AT,
  updatedAt: new Date('2026-11-10T10:00:00Z'),
  title: 'Plan',
  content: '# Plan',
  contentHash: HASH,
  diagrams: null,
  diagramsHash: '',
  repositories: [],
  createdByUser: { externalId: 'u-1', name: 'Creator', email: 'c@example.com' },
  ownerUser: null,
  commentThreads: [mockThread('t-1', 0)],
});

let mockPlan: ReturnType<typeof teamPlan> | null = null;
let mockEditedMeanwhile = false;
const mockTold: unknown[] = [];

jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => ({
  prisma: {
    organizationUser: { findMany: async () => [] },
    sharedPlan: {
      findUnique: async ({
        include: { commentThreads },
      }: {
        include: {
          commentThreads: {
            take?: number;
            include: { comments: { take?: number } };
          };
        };
      }) =>
        mockPlan && {
          ...mockPlan,
          commentThreads: mockPlan.commentThreads
            .slice(0, commentThreads.take)
            .map((thread) => ({
              ...thread,
              comments: thread.comments.slice(
                0,
                commentThreads.include.comments.take,
              ),
            })),
        },
      deleteMany: async ({
        where,
      }: {
        where: { id: number; remoteRevisionNumber?: number };
      }) => {
        if (mockPlan && mockEditedMeanwhile) mockPlan.remoteRevisionNumber += 1;
        const revision = where.remoteRevisionNumber;
        if (
          mockPlan?.id !== where.id ||
          (revision !== undefined && revision !== mockPlan.remoteRevisionNumber)
        )
          return { count: 0 };
        mockPlan = null;
        return { count: 1 };
      },
    },
  },
}));
jest.mock('../plan-realtime-publish', () => ({
  publishPlanDetailEvent: async (
    _scope: unknown,
    id: string,
    revision: number,
  ) => {
    mockTold.push([id, revision]);
  },
}));
jest.mock('@/lib/brand', () => ({
  requireBrandForRoute: (): Promise<{ namespace: string }> =>
    Promise.resolve({ namespace: 'canopy' }),
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/lib/canopy-api-auth'),
  getCurrentCanopyApiUser: (): Promise<{
    ok: true;
    user: CurrentCanopyApiUser;
  }> => Promise.resolve({ ok: true, user: mockUser }),
}));
jest.mock('@/lib/observability/api-route', () => ({
  v1Route: <T>(_label: string, handler: T): T => handler,
}));
jest.mock('@/lib/plans/plan-web-session', () => ({
  getCanopyApiUserForWebSession: (): Promise<CurrentCanopyApiUser> =>
    Promise.resolve(mockUser),
}));
const mockOutcomes = new Map<string, unknown>();
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: async (
    _session: unknown,
    _operation: unknown,
    key: string,
    _params: unknown,
    run: () => Promise<unknown>,
  ): Promise<unknown> => {
    if (mockOutcomes.has(key)) return mockOutcomes.get(key);
    const result = await run();
    mockOutcomes.set(key, result);
    return result;
  },
}));

function apiUser(
  overrides: Partial<CurrentCanopyApiUser> = {},
): CurrentCanopyApiUser {
  return {
    apiKeyId: 1,
    apiKeySource: 'MANUAL',
    id: 1,
    externalId: 'u-1',
    name: 'Creator',
    email: 'creator@example.com',
    image: null,
    role: 'DEVELOPER',
    status: 'ACTIVE',
    isAnonymous: false,
    isServiceAccount: false,
    personalOrganizationId: null,
    personalOrganizationExternalId: null,
    organizationIds: [10],
    organizationTeamIds: [20],
    organizationExternalIds: ['org-ext'],
    organizationTeamExternalIds: ['team-ext'],
    ...overrides,
  };
}

let mockUser = apiUser();
const teammate = apiUser({ id: 2, externalId: 'u-2' });

function request(handler: typeof GET, query = ''): Promise<Response> {
  return handler(
    new Request(`https://example.test/api/v1/canopy/plans/${PLAN_ID}${query}`),
    { params: Promise.resolve({ brandNamespace: 'canopy', planId: PLAN_ID }) },
  );
}

function revoke(idempotencyKey: string, expectedRevision = 2) {
  return outcome(
    WEB_CORE_PUBLICATION_OPERATIONS['core.publication.delete'].handle({
      session: webCoreTestSession(1),
      params: {
        publicationId: PLAN_ID,
        expectedRevision,
        _meta: { idempotencyKey },
      },
    }),
  );
}

beforeEach(() => {
  mockPlan = teamPlan();
  mockEditedMeanwhile = false;
  mockTold.length = 0;
  mockOutcomes.clear();
  mockUser = apiUser();
});

it.each([
  ['the creator', {}],
  [
    'a creator who left the team',
    {
      organizationIds: [],
      organizationTeamIds: [],
      organizationExternalIds: [],
      organizationTeamExternalIds: [],
    },
  ],
])('lets %s stop sharing a plan and tells open viewers', async (_who, user) => {
  mockUser = apiUser(user);
  const response = await request(DELETE);
  expect(await response.json()).toEqual({ unshared: true });
  expect(mockPlan).toBeNull();
  expect(mockTold).toEqual([[PLAN_ID, 2]]);
});

it('answers a teammate who can read the plan as if it did not exist', async () => {
  mockUser = teammate;
  expect((await request(GET)).status).toBe(200);
  const refused = await request(DELETE);
  expect(await revoke('teammate')).toMatchObject({
    ok: false,
    error: { kind: 'not_found' },
  });
  expect(mockPlan).not.toBeNull();
  expect(mockTold).toEqual([]);

  mockPlan = null;
  const missing = await request(DELETE);
  expect([refused.status, missing.status]).toEqual([404, 404]);
  expect(await refused.json()).toEqual(await missing.json());
});

it.each([
  ['before', 7, false],
  ['while', 2, true],
])(
  'keeps a plan that changed %s it was being unshared',
  async (_when, expected, editedMeanwhile) => {
    mockEditedMeanwhile = editedMeanwhile;
    expect(await revoke('stale', expected)).toMatchObject({
      ok: false,
      error: { kind: 'conflict', code: 'core.publication.revisionConflict' },
    });
    expect(mockPlan).not.toBeNull();
    expect(mockTold).toEqual([]);
  },
);

it('answers a repeated request with the same revoked publication', async () => {
  const first = await revoke('k1');
  expect(first).toEqual({
    ok: true,
    result: {
      publicationId: PLAN_ID,
      resource: { kind: 'plan', id: 'local-plan', revision: 3, digest: HASH },
      scope: 'team',
      audienceIds: ['team-ext'],
      sourceRevision: 3,
      sourceDigest: HASH,
      remoteId: PLAN_ID,
      state: 'revoked',
      consent: 'explicit_user',
      createdAt: '2026-11-10T09:00:00.000Z',
      updatedAt: '2026-11-10T10:00:00.000Z',
      revision: 2,
    },
  });
  if (first.ok) PublicationSchema.parse(first.result);
  expect(await revoke('k1')).toEqual(first);
  expect(await revoke('k2')).toMatchObject({
    ok: false,
    error: { kind: 'not_found' },
  });
});

function shareComments(count: number): void {
  mockPlan = {
    ...teamPlan(),
    commentThreads: [mockThread('t-large', count), mockThread('t-empty', 0)],
  };
}
async function commentPage(cursor?: string) {
  const query = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
  const response = await request(GET, `?view=comments${query}`);
  return { status: response.status, body: await response.json() };
}

it.each([
  ['all of a long thread', 1_030, 1_030],
  ['at most 2,000 comments of a thread', 2_050, 2_000],
])('pages through %s in order, once each', async (_title, saved, shown) => {
  shareComments(saved);
  const threads: { id: string; comments: { id: string }[] }[] = [];
  const continued: unknown[] = [];
  let cursor: string | undefined;
  do {
    const { status, body } = await commentPage(cursor);
    expect(status).toBe(200);
    threads.push(...body.commentThreads);
    continued.push(body.continued);
    cursor = body.nextCursor;
  } while (cursor && continued.length < 5);
  expect(continued).toEqual([undefined, true]);
  expect(threads[0].comments.length).toBeGreaterThan(999);
  expect(threads.map(({ id }) => id)).toEqual([
    't-large',
    't-large',
    't-empty',
  ]);
  expect(
    threads.flatMap(({ comments }) => comments.map(({ id }) => id)),
  ).toEqual(Array.from({ length: shown }, (_, i) => `c-${String(i)}`));
});

it('resumes comments only from a cursor it gave out for the same comments', async () => {
  shareComments(1_030);
  const { body } = await commentPage();
  const [hash] = body.nextCursor.split('.');
  expect((await commentPage(`${hash}.1.0`)).body).toEqual({
    commentThreads: [expect.objectContaining({ id: 't-empty', comments: [] })],
  });
  for (const [cursor, status] of [
    [`${hash}.0.0001`, 400],
    [`${hash}.00.1`, 400],
    [`${hash}.0.1030`, 400],
    [`${hash}.2.0`, 400],
    [`${'b'.repeat(64)}.0.0`, 409],
  ] as const)
    expect([cursor, (await commentPage(cursor)).status]).toEqual([
      cursor,
      status,
    ]);
});
