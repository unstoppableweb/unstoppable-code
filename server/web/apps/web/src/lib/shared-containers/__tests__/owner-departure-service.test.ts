const mockPrisma = {
  organizationUser: { findUnique: jest.fn() },
  organizationConfig: { findUnique: jest.fn() },
  sharedContainer: { findMany: jest.fn() },
  sharedContainerOwnerDepartureNotice: {
    createMany: jest.fn(),
    findMany: jest.fn(),
    deleteMany: jest.fn(),
  },
};
jest.mock('@/lib/prisma', () => ({
  prisma: {
    organizationUser: {
      findUnique: (...args: unknown[]) =>
        mockPrisma.organizationUser.findUnique(...args),
    },
    organizationConfig: {
      findUnique: (...args: unknown[]) =>
        mockPrisma.organizationConfig.findUnique(...args),
    },
    sharedContainer: {
      findMany: (...args: unknown[]) =>
        mockPrisma.sharedContainer.findMany(...args),
    },
    sharedContainerOwnerDepartureNotice: {
      createMany: (...args: unknown[]) =>
        mockPrisma.sharedContainerOwnerDepartureNotice.createMany(...args),
      findMany: (...args: unknown[]) =>
        mockPrisma.sharedContainerOwnerDepartureNotice.findMany(...args),
      deleteMany: (...args: unknown[]) =>
        mockPrisma.sharedContainerOwnerDepartureNotice.deleteMany(...args),
    },
  },
}));
jest.mock('@/lib/teams/team-service', () => ({
  TeamServiceError: class extends Error {},
}));
import { prisma } from '@/lib/prisma';
import {
  recordSharedContainerOwnerDeparture,
  listSharedContainerOwnerDepartures,
  dismissSharedContainerOwnerDeparture,
  pruneExpiredOwnerDepartureNotices,
} from '../owner-departure-service';

beforeEach(() => {
  jest.resetAllMocks();
  mockPrisma.organizationUser.findUnique.mockResolvedValue({
    nameOverride: ' Team name ',
    user: { name: 'Account name' },
  });
  mockPrisma.organizationConfig.findUnique.mockResolvedValue(null);
  mockPrisma.sharedContainer.findMany.mockResolvedValue([]);
  mockPrisma.sharedContainerOwnerDepartureNotice.createMany.mockResolvedValue({
    count: 1,
  });
});

it.each([false, true])(
  'snapshots only eligible distinct recipients with audience-safe names (direct sharing: %s)',
  async (directAllowed) => {
    if (directAllowed) {
      mockPrisma.organizationConfig.findUnique.mockResolvedValue({
        allowExternalContainerSharing: true,
      });
    }
    mockPrisma.sharedContainer.findMany.mockResolvedValue([
      {
        externalId: 'container',
        containerType: 'CLOUD_CHAT',
        title: 'old',
        cloudChat: { externalId: 'chat', title: '🚀'.repeat(300) },
        grants: [
          { recipientUserId: 1, audience: 'ORGANIZATION' },
          { recipientUserId: 2, audience: 'ORGANIZATION' },
          { recipientUserId: 2, audience: 'ORGANIZATION' },
          { recipientUserId: 3, audience: 'ORGANIZATION' },
          { recipientUserId: 4, audience: 'DIRECT' },
          { recipientUserId: null, audience: 'ORGANIZATION' },
        ],
        dismissals: [{ recipientUserId: 3 }],
      },
      {
        externalId: 'direct-worktree',
        containerType: 'CODE_WORKTREE',
        title: 'Direct worktree',
        cloudChat: null,
        grants: [{ recipientUserId: 4, audience: 'DIRECT' }],
        dismissals: [],
      },
    ]);
    expect(
      await recordSharedContainerOwnerDeparture(prisma, {
        organizationId: 7,
        ownerUserId: 1,
        reason: 'LEFT',
      }),
    ).toBe(1);
    expect(mockPrisma.sharedContainer.findMany.mock.calls[0][0].where).toEqual({
      organizationId: 7,
      ownerUserId: 1,
      OR: [
        { containerType: { in: ['CODE_WORKTREE', 'COWORK_WORK_ENTRY'] } },
        {
          containerType: 'CLOUD_CHAT',
          ownerMembership: {
            is: {
              user: {
                status: 'ACTIVE',
                isAnonymous: false,
                role: { in: ['DEVELOPER', 'ADMIN'] },
              },
            },
          },
          cloudChat: {
            provisioningState: 'READY',
            archivedAt: null,
            purgedAt: null,
            workspace: { archivedAt: null, purgedAt: null },
          },
        },
      ],
    });
    expect(
      mockPrisma.sharedContainerOwnerDepartureNotice.createMany,
    ).toHaveBeenCalledWith({
      skipDuplicates: true,
      data: [
        {
          organizationId: 7,
          recipientUserId: 2,
          containerExternalId: 'container',
          containerType: 'CLOUD_CHAT',
          cloudChatExternalId: 'chat',
          title: '🚀'.repeat(256),
          ownerName: 'Team name',
          reason: 'LEFT',
        },
        ...(directAllowed
          ? [
              {
                organizationId: 7,
                recipientUserId: 4,
                containerExternalId: 'direct-worktree',
                containerType: 'CODE_WORKTREE',
                cloudChatExternalId: null,
                title: 'Direct worktree',
                ownerName: 'Account name',
                reason: 'LEFT',
              },
            ]
          : []),
      ],
    });
  },
);

it('does not write for missing membership or no containers', async () => {
  expect(
    await recordSharedContainerOwnerDeparture(prisma, {
      organizationId: 7,
      ownerUserId: 1,
      reason: 'REMOVED',
    }),
  ).toBe(0);
  mockPrisma.organizationUser.findUnique.mockResolvedValue(null);
  expect(
    await recordSharedContainerOwnerDeparture(prisma, {
      organizationId: 7,
      ownerUserId: 1,
      reason: 'REMOVED',
    }),
  ).toBe(0);
  expect(
    mockPrisma.sharedContainerOwnerDepartureNotice.createMany,
  ).not.toHaveBeenCalled();
});

it('lists former-member notices by recipient, surface, organization and strict retention with stable ordering', async () => {
  mockPrisma.sharedContainerOwnerDepartureNotice.findMany.mockResolvedValue([]);
  await listSharedContainerOwnerDepartures(
    { id: 2 },
    {
      surface: 'desktop',
      organizationId: '00000000-0000-4000-8000-000000000001',
      now: new Date('2026-11-04T00:00:00Z'),
    },
  );
  expect(
    mockPrisma.sharedContainerOwnerDepartureNotice.findMany,
  ).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        recipientUserId: 2,
        organization: { externalId: '00000000-0000-4000-8000-000000000001' },
        containerType: { in: ['CODE_WORKTREE', 'COWORK_WORK_ENTRY'] },
        createdAt: { gte: new Date('2026-05-08T00:00:00Z') },
      },
      orderBy: [{ createdAt: 'desc' }, { externalId: 'desc' }],
    }),
  );
  expect(mockPrisma.organizationUser.findUnique).not.toHaveBeenCalled();
});

it('dismisses only the recipient record and returns the same coded 404 on absent or foreign IDs', async () => {
  mockPrisma.sharedContainerOwnerDepartureNotice.deleteMany.mockResolvedValue({
    count: 0,
  });
  await expect(
    dismissSharedContainerOwnerDeparture({ id: 2 }, 'notice'),
  ).rejects.toMatchObject({
    status: 404,
    code: 'shared_container_owner_departure_not_found',
  });
  expect(
    mockPrisma.sharedContainerOwnerDepartureNotice.deleteMany,
  ).toHaveBeenCalledWith({
    where: { externalId: 'notice', recipientUserId: 2 },
  });
});

it('bounds GC, reports actual deletes, and never loops or writes on dry run', async () => {
  mockPrisma.sharedContainerOwnerDepartureNotice.findMany.mockResolvedValue([
    { id: 1 },
    { id: 2 },
  ]);
  mockPrisma.sharedContainerOwnerDepartureNotice.deleteMany.mockResolvedValue({
    count: 1,
  });
  expect(await pruneExpiredOwnerDepartureNotices({ batchSize: 2 })).toEqual({
    deleted: 1,
    hasMore: true,
  });
  mockPrisma.sharedContainerOwnerDepartureNotice.deleteMany.mockClear();
  expect(
    await pruneExpiredOwnerDepartureNotices({ batchSize: 2, dryRun: true }),
  ).toEqual({ deleted: 0, hasMore: true });
  expect(
    mockPrisma.sharedContainerOwnerDepartureNotice.deleteMany,
  ).not.toHaveBeenCalled();
});

it.each([
  {
    override: ' ',
    name: ' Account name ',
    title: ' ',
    expectedName: 'Account name',
    expectedTitle: 'Shared container',
  },
  {
    override: null,
    name: '',
    title: ' Source ',
    expectedName: 'Former member',
    expectedTitle: 'Source',
  },
  {
    override: 'x'.repeat(300),
    name: 'Account',
    title: 'y'.repeat(300),
    expectedName: 'x'.repeat(256),
    expectedTitle: 'y'.repeat(256),
  },
])(
  'normalizes blank and overlength metadata without blocking departure: %j',
  async ({ override, name, title, expectedName, expectedTitle }) => {
    mockPrisma.organizationUser.findUnique.mockResolvedValue({
      nameOverride: override,
      user: { name },
    });
    mockPrisma.sharedContainer.findMany.mockResolvedValue([
      {
        externalId: 'container',
        containerType: 'CODE_WORKTREE',
        title,
        cloudChat: null,
        grants: [{ recipientUserId: 2, audience: 'ORGANIZATION' }],
        dismissals: [],
      },
    ]);
    await recordSharedContainerOwnerDeparture(prisma, {
      organizationId: 7,
      ownerUserId: 1,
      reason: 'REMOVED',
    });
    expect(
      mockPrisma.sharedContainerOwnerDepartureNotice.createMany,
    ).toHaveBeenCalledWith({
      skipDuplicates: true,
      data: [
        expect.objectContaining({
          ownerName: expectedName,
          title: expectedTitle,
        }),
      ],
    });
  },
);
