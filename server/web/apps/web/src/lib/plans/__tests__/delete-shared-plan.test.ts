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
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { WEB_CORE_PUBLICATION_OPERATIONS } from '@/lib/web-core/publication-operations';
import { outcome, webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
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
