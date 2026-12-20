// Golden (CAN-5904): stopping sharing a plan is a creator-only hard delete
// guarded by the stored revision, and core.publication.delete answers its
// tombstone through that same service.
jest.mock('server-only', () => ({}));

const mockFindUnique = jest.fn();
const mockDeleteMany = jest.fn();
jest.mock('@/lib/prisma', () => ({
  prisma: {
    sharedPlan: {
      findUnique: (...args: unknown[]): unknown => mockFindUnique(...args),
      deleteMany: (...args: unknown[]): unknown => mockDeleteMany(...args),
    },
  },
}));
const mockPublish = jest.fn();
jest.mock('../plan-realtime-publish', () => ({
  publishPlanDetailEvent: (...args: unknown[]): unknown => mockPublish(...args),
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
// An in-memory stand-in for the Prisma-backed store: it replays the stored
// outcome for a key, so the replay case below pins the handler's wiring (the
// tombstone outlives the deleted row), not the store's own persistence.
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

import { PublicationSchema } from '@canopy/protocol/canopy-core';
import type { WirePlanCommentThread } from '@canopy/protocol/plans';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { WEB_CORE_PUBLICATION_OPERATIONS } from '@/lib/web-core/publication-operations';
import { outcome, webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import { GET as getSharedPlanRoute } from '@/app/api/v1/[brandNamespace]/plans/[planId]/route';
import { planCommentPage } from '../plan-comment-page';
import { PlanParseError, PlanServiceError } from '../plan-errors';
import { deleteSharedPlan, deleteSharedPlanRecord } from '../plan-service';

const PLAN_ID = '7b0c3a52-1f7e-4a54-9a59-1f3c9d1e2b40';
const HASH = 'a'.repeat(64);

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

const creator = apiUser();
let mockUser = creator;

/** A plan shared with team 20, created by user 1, at remote revision 2. */
function sharedPlanRow(overrides: Record<string, unknown> = {}): object {
  return {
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
    createdAt: new Date('2026-11-10T09:00:00Z'),
    updatedAt: new Date('2026-11-10T10:00:00Z'),
    ...overrides,
  };
}

beforeEach(() => {
  mockFindUnique.mockReset().mockResolvedValue(sharedPlanRow());
  mockDeleteMany.mockReset().mockResolvedValue({ count: 1 });
  mockPublish.mockReset().mockResolvedValue(undefined);
  mockOutcomes.clear();
  mockUser = creator;
});

describe('stopping sharing a plan (CAN-5904)', () => {
  it('lets the creator delete it and tells open viewers', async () => {
    await expect(deleteSharedPlan(creator, PLAN_ID)).resolves.toEqual({
      unshared: true,
    });
    expect(mockDeleteMany).toHaveBeenCalledWith({ where: { id: 99 } });
    expect(mockPublish).toHaveBeenCalledWith(expect.anything(), PLAN_ID, 2);
  });

  it('answers a teammate who can read it the same 404 as a missing plan', async () => {
    const teammate = apiUser({ id: 2, externalId: 'u-2' });
    await expect(deleteSharedPlan(teammate, PLAN_ID)).rejects.toMatchObject({
      status: 404,
    });
    mockFindUnique.mockResolvedValue(null);
    await expect(deleteSharedPlan(creator, PLAN_ID)).rejects.toMatchObject({
      status: 404,
    });
    expect(mockDeleteMany).not.toHaveBeenCalled();
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it('lets a creator who left the team still stop sharing', async () => {
    const leftTeam = apiUser({
      organizationIds: [],
      organizationTeamIds: [],
      organizationExternalIds: [],
      organizationTeamExternalIds: [],
    });
    await expect(deleteSharedPlan(leftTeam, PLAN_ID)).resolves.toEqual({
      unshared: true,
    });
    expect(mockDeleteMany).toHaveBeenCalledWith({ where: { id: 99 } });
  });

  it('refuses a stale expected revision before and during the delete', async () => {
    await expect(
      deleteSharedPlanRecord(creator, PLAN_ID, {
        expectedRemoteRevisionNumber: 1,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(mockDeleteMany).not.toHaveBeenCalled();

    // A concurrent update moved the revision between the read and the delete.
    mockDeleteMany.mockResolvedValue({ count: 0 });
    await expect(
      deleteSharedPlanRecord(creator, PLAN_ID, {
        expectedRemoteRevisionNumber: 2,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(mockDeleteMany).toHaveBeenLastCalledWith({
      where: { id: 99, remoteRevisionNumber: 2 },
    });
    expect(mockPublish).not.toHaveBeenCalled();
  });
});

describe('core.publication.delete on the web core (CAN-5904)', () => {
  const operation = WEB_CORE_PUBLICATION_OPERATIONS['core.publication.delete'];

  function revoke(key: string, expectedRevision = 2) {
    return outcome(
      operation.handle({
        session: webCoreTestSession(1),
        params: {
          publicationId: PLAN_ID,
          expectedRevision,
          _meta: { idempotencyKey: key },
        },
      }),
    );
  }

  it('answers the revoked tombstone and replays it for the same key', async () => {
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
    if (first.ok)
      expect(PublicationSchema.safeParse(first.result).success).toBe(true);

    mockFindUnique.mockResolvedValue(null);
    await expect(revoke('k1')).resolves.toEqual(first);
    await expect(revoke('k2')).resolves.toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
    });
  });

  it("answers not_found for someone else's plan", async () => {
    mockUser = apiUser({ id: 2, externalId: 'u-2' });
    await expect(revoke('k3')).resolves.toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
    });
    expect(mockDeleteMany).not.toHaveBeenCalled();
  });

  it('maps revision drift to a conflict', async () => {
    await expect(revoke('k4', 7)).resolves.toMatchObject({
      ok: false,
      error: { kind: 'conflict', code: 'core.publication.revisionConflict' },
    });
    expect(mockDeleteMany).not.toHaveBeenCalled();
  });
});

describe('shared plan comment paging (CAN-9910)', () => {
  const mkThread = (id: string, n: number): WirePlanCommentThread => ({
    id,
    status: 'open',
    createdAt: '2026-11-10T09:00:00.000Z',
    anchor: { quote: 'Plan' },
    anchorState: 'matched',
    comments: Array.from({ length: n }, (_, i) => ({
      id: `c-${String(i)}`,
      author: 'user' as const,
      body: 'x'.repeat(4_000),
      createdAt: '2026-11-10T09:00:00.000Z',
    })),
  });

  it('continues a thread past comment offset 999 and validates cursors', () => {
    const big = mkThread('t-large', 1_030);
    const empty = mkThread('t-empty', 0);
    const first = planCommentPage([big], null);
    expect(first.continued).toBeUndefined();
    expect(first.nextCursor).toMatch(/^[a-f0-9]{64}\.0\.\d{4,}$/);
    const splitAt = first.commentThreads[0].comments.length;
    expect(splitAt).toBeGreaterThan(999);
    expect(splitAt).toBeLessThan(1_030);
    const second = planCommentPage([big], first.nextCursor ?? null);
    expect([second.continued, second.nextCursor]).toEqual([true, undefined]);
    expect(
      [first, second].flatMap((p) =>
        p.commentThreads[0].comments.map((c) => c.id),
      ),
    ).toEqual(big.comments.map((c) => c.id));
    const hash = planCommentPage([big, empty], null).nextCursor?.split('.')[0];
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    for (const bad of [`${hash}.0.0001`, `${hash}.00.1`, `${hash}.0.1030`])
      expect(() => planCommentPage([big, empty], bad)).toThrow(PlanParseError);
    expect(() => planCommentPage([big], `${'b'.repeat(64)}.0.0`)).toThrow(
      PlanServiceError,
    );
    expect(planCommentPage([big, empty], `${hash}.1.0`)).toEqual({
      commentThreads: [empty],
    });
  });

  it('pages an oversized thread past offset 999 through GET ?view=comments while keeping reads bounded', async () => {
    const mkDbComments = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        clientCommentId: `c-${String(i)}`,
        authorKind: 'USER' as const,
        body: 'x'.repeat(4_000),
        createdAt: new Date('2026-11-10T09:00:00.000Z'),
        authorUser: { externalId: 'u-1', name: 'Creator' },
      }));
    const mkDbPlan = (commentCount: number) => ({
      ...sharedPlanRow({
        ownerType: 'USER',
        ownerUserId: 1,
        ownerOrganizationTeamId: null,
        ownerOrganizationTeam: null,
        title: 'Large thread plan',
        content: '# Plan',
        contentHash: HASH,
        diagrams: null,
        diagramsHash: '',
        repositories: [],
        createdByUser: {
          externalId: 'u-1',
          name: 'Creator',
          email: 'creator@example.com',
        },
        ownerUser: { externalId: 'u-1', name: 'Creator' },
      }),
      commentThreads: [
        {
          clientThreadId: 't-large',
          status: 'OPEN' as const,
          createdAt: new Date('2026-11-10T09:00:00.000Z'),
          anchor: { quote: 'Plan' },
          anchorState: 'MATCHED' as const,
          comments: mkDbComments(commentCount),
        },
      ],
    });
    const sliceByInclude = (
      dbPlan: ReturnType<typeof mkDbPlan>,
      args: {
        include?: {
          commentThreads?: {
            take?: number;
            include?: { comments?: { take?: number } };
          };
        };
      },
    ) => {
      const threadTake = args.include?.commentThreads?.take;
      const commentTake = args.include?.commentThreads?.include?.comments?.take;
      return {
        ...dbPlan,
        commentThreads: dbPlan.commentThreads
          .slice(0, threadTake ?? dbPlan.commentThreads.length)
          .map((t) => ({
            ...t,
            comments: t.comments.slice(0, commentTake ?? t.comments.length),
          })),
      };
    };

    const plan1030 = mkDbPlan(1_030);
    mockFindUnique.mockImplementation(
      (args: Parameters<typeof sliceByInclude>[1]) =>
        Promise.resolve(sliceByInclude(plan1030, args)),
    );
    const routeCtx = {
      params: Promise.resolve({ brandNamespace: 'canopy', planId: PLAN_ID }),
    };
    const res1 = await getSharedPlanRoute(
      new Request(
        `https://example.test/api/v1/canopy/plans/${PLAN_ID}?view=comments`,
      ),
      routeCtx,
    );
    expect(res1.status).toBe(200);
    const page1 = (await res1.json()) as {
      commentThreads: WirePlanCommentThread[];
      continued?: boolean;
      nextCursor?: string;
    };
    expect(page1.continued).toBeUndefined();
    expect(page1.nextCursor).toMatch(/^[a-f0-9]{64}\.0\.\d{4,}$/);
    expect(page1.commentThreads[0].comments.length).toBeGreaterThan(999);
    expect(page1.commentThreads[0].comments.length).toBeLessThan(1_030);

    const res2 = await getSharedPlanRoute(
      new Request(
        `https://example.test/api/v1/canopy/plans/${PLAN_ID}?view=comments&cursor=${encodeURIComponent(page1.nextCursor ?? '')}`,
      ),
      routeCtx,
    );
    expect(res2.status).toBe(200);
    const page2 = (await res2.json()) as {
      commentThreads: WirePlanCommentThread[];
      continued?: boolean;
      nextCursor?: string;
    };
    expect([page2.continued, page2.nextCursor]).toEqual([true, undefined]);
    expect(
      [page1, page2].flatMap((p) =>
        p.commentThreads[0].comments.map((c) => c.id),
      ),
    ).toEqual(Array.from({ length: 1_030 }, (_, i) => `c-${String(i)}`));

    // Verify reads remain bounded (take is explicitly set and caps >2000 rows).
    const lastFindArgs = mockFindUnique.mock.calls.at(-1)?.[0] as {
      include?: {
        commentThreads?: {
          take?: number;
          include?: { comments?: { take?: number } };
        };
      };
    };
    const commentTake =
      lastFindArgs?.include?.commentThreads?.include?.comments?.take;
    expect(commentTake).toBe(2_000);
    const plan2050 = mkDbPlan(2_050);
    mockFindUnique.mockImplementation(
      (args: Parameters<typeof sliceByInclude>[1]) =>
        Promise.resolve(sliceByInclude(plan2050, args)),
    );
    const collected: string[] = [];
    let cursor: string | undefined;
    for (let step = 0; step < 5; step++) {
      const url = cursor
        ? `https://example.test/api/v1/canopy/plans/${PLAN_ID}?view=comments&cursor=${encodeURIComponent(cursor)}`
        : `https://example.test/api/v1/canopy/plans/${PLAN_ID}?view=comments`;
      const res = await getSharedPlanRoute(new Request(url), routeCtx);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        commentThreads: WirePlanCommentThread[];
        nextCursor?: string;
      };
      collected.push(...body.commentThreads[0].comments.map((c) => c.id));
      cursor = body.nextCursor;
      if (!cursor) break;
    }
    expect(cursor).toBeUndefined();
    expect(collected).toHaveLength(2_000);
  });
});
