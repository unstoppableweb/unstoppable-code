import type { SidebarItemGroup } from '@canopy/protocol/sidebar';

type MockWorkspace = {
  id: number;
  account: { userId: number };
  archivedAt: Date | null;
  purgedAt: Date | null;
  installedFromTemplateClaimToken: string | null;
  itemGroups: unknown;
  itemGroupsRevision: number;
};

type WorkspaceUpdateArgs = {
  where: { id: number };
  data: {
    itemGroups: unknown;
    itemGroupsRevision: { increment: number };
  };
};

type MockLiveChatRecency = {
  updatedAt: Date;
  cloudWorktree: {
    lastActivityAt: Date | null;
    createdAt: Date;
  } | null;
};

type MockLiveChat = MockLiveChatRecency & { externalId: string };

type MockTransaction = {
  cloudWorkspace: {
    findUnique(args: unknown): Promise<MockWorkspace | null>;
    update(args: WorkspaceUpdateArgs): Promise<void>;
  };
  cloudChat: {
    findMany(args: unknown): Promise<MockLiveChat[]>;
  };
};

const USER_ID = 7;
const WORKSPACE_ID = '123e4567-e89b-12d3-a456-426614174000';
const ITEM_A = '223e4567-e89b-12d3-a456-426614174000';
const ITEM_B = '323e4567-e89b-12d3-a456-426614174000';
const ITEM_C = '423e4567-e89b-12d3-a456-426614174000';
const ITEM_D = '523e4567-e89b-12d3-a456-426614174000';

const mockWorkspace: MockWorkspace = {
  id: 1,
  account: { userId: USER_ID },
  archivedAt: null,
  purgedAt: null,
  installedFromTemplateClaimToken: null,
  itemGroups: null,
  itemGroupsRevision: 0,
};
let mockLiveItemIds: string[] = [];
let mockLiveItemRecency = new Map<string, MockLiveChatRecency>();
const mockLockTails = new Map<number, Promise<void>>();
const mockLockReleases = new WeakMap<MockTransaction, () => void>();

async function mockAcquireCloudWorkspaceLock(
  tx: MockTransaction,
  workspaceId: number,
): Promise<void> {
  const previous = mockLockTails.get(workspaceId) ?? Promise.resolve();
  let release = () => {};
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  mockLockTails.set(workspaceId, current);
  await previous;
  mockLockReleases.set(tx, release);
}

function createMockTransaction(): MockTransaction {
  return {
    cloudWorkspace: {
      findUnique: async () => mockWorkspace,
      update: async ({ data }) => {
        mockWorkspace.itemGroups = data.itemGroups;
        mockWorkspace.itemGroupsRevision += data.itemGroupsRevision.increment;
      },
    },
    cloudChat: {
      findMany: async () =>
        mockLiveItemIds.map((externalId) => ({
          externalId,
          updatedAt:
            mockLiveItemRecency.get(externalId)?.updatedAt ??
            new Date('2026-10-01T12:00:00.000Z'),
          cloudWorktree:
            mockLiveItemRecency.get(externalId)?.cloudWorktree ?? null,
        })),
    },
  };
}

const mockPrisma = {
  cloudWorkspace: {
    findFirst: async () => ({ id: mockWorkspace.id }),
  },
  $transaction: async (
    work: (tx: MockTransaction) => Promise<unknown>,
  ): Promise<unknown> => {
    const tx = createMockTransaction();
    try {
      return await work(tx);
    } finally {
      mockLockReleases.get(tx)?.();
    }
  },
};

jest.mock('@/lib/prisma', () => ({
  get prisma(): typeof mockPrisma {
    return mockPrisma;
  },
}));
jest.mock('@/lib/cloud/cloud-lifecycle-service', () => ({
  lockCloudWorkspace: mockAcquireCloudWorkspaceLock,
}));

import { CloudItemGroupConflictError } from '@/lib/cloud/cloud-item-group-model';
import { assignCloudItemToNamedGroup } from '@/lib/cloud/cloud-item-group-service';

function group(
  id: string,
  name: string,
  color: SidebarItemGroup['color'],
  memberIds: string[],
): SidebarItemGroup {
  return { id, name, color, collapsed: false, memberIds };
}

function seedGroups(groups: SidebarItemGroup[]): void {
  mockWorkspace.itemGroups = { version: 1, groups };
  mockWorkspace.itemGroupsRevision = 0;
}

describe('assignCloudItemToNamedGroup', () => {
  beforeEach(() => {
    mockLiveItemIds = [ITEM_A, ITEM_B, ITEM_C, ITEM_D];
    mockLiveItemRecency = new Map();
    mockWorkspace.itemGroups = null;
    mockWorkspace.itemGroupsRevision = 0;
    mockLockTails.clear();
  });

  it('reuses the matching group with the most recently active member', async () => {
    seedGroups([
      group('grp-older', 'Build Team', 'categorical-2', [ITEM_A]),
      group('grp-newer', 'BUILD   TEAM', 'categorical-5', [ITEM_B]),
    ]);
    mockLiveItemRecency.set(ITEM_A, {
      updatedAt: new Date('2026-10-03T12:00:00.000Z'),
      cloudWorktree: {
        lastActivityAt: new Date('2026-10-01T12:00:00.000Z'),
        createdAt: new Date('2026-09-29T12:00:00.000Z'),
      },
    });
    mockLiveItemRecency.set(ITEM_B, {
      updatedAt: new Date('2026-09-30T12:00:00.000Z'),
      cloudWorktree: {
        lastActivityAt: new Date('2026-10-02T12:00:00.000Z'),
        createdAt: new Date('2026-09-30T12:00:00.000Z'),
      },
    });

    const result = await assignCloudItemToNamedGroup(USER_ID, WORKSPACE_ID, {
      itemId: ITEM_C,
      name: 'build team',
    });

    expect(result.created).toBe(false);
    expect(result.group.id).toBe('grp-newer');
    expect(result.group.memberIds).toEqual([ITEM_B, ITEM_C]);
    expect(
      result.state.groups.find(({ id }) => id === 'grp-older')?.memberIds,
    ).toEqual([ITEM_A]);
  });

  it('creates a group with the requested name, color, and item', async () => {
    const result = await assignCloudItemToNamedGroup(USER_ID, WORKSPACE_ID, {
      itemId: ITEM_A,
      name: '  New group  ',
      color: 'categorical-2',
    });

    expect(result.created).toBe(true);
    expect(result.group.name).toBe('New group');
    expect(result.group.color).toBe('categorical-2');
    expect(result.group.memberIds).toEqual([ITEM_A]);
    expect(result.state.revision).toBe(1);
    expect(mockWorkspace.itemGroupsRevision).toBe(1);
  });

  it('reuses the first navigation-ordered name match and keeps its color', async () => {
    seedGroups([
      group('grp-first', 'Build Team', 'categorical-2', [ITEM_B]),
      group('grp-second', 'BUILD   TEAM', 'categorical-5', [ITEM_A, ITEM_C]),
    ]);

    const result = await assignCloudItemToNamedGroup(USER_ID, WORKSPACE_ID, {
      itemId: ITEM_A,
      name: '  build   team  ',
      color: 'categorical-6',
    });

    expect(result.created).toBe(false);
    expect(result.group.id).toBe('grp-first');
    expect(result.group.color).toBe('categorical-2');
    expect(result.group.memberIds).toEqual([ITEM_B, ITEM_A]);
    expect(
      result.state.groups.find(({ id }) => id === 'grp-second')?.memberIds,
    ).toEqual([ITEM_C]);
    expect(result.state.revision).toBe(1);
    expect(mockWorkspace.itemGroupsRevision).toBe(1);
  });

  it('serializes concurrent assignments so a new name creates one group', async () => {
    const [first, second] = await Promise.all([
      assignCloudItemToNamedGroup(USER_ID, WORKSPACE_ID, {
        itemId: ITEM_A,
        name: 'Shared group',
      }),
      assignCloudItemToNamedGroup(USER_ID, WORKSPACE_ID, {
        itemId: ITEM_B,
        name: ' shared   GROUP ',
      }),
    ]);

    expect([first.created, second.created].filter(Boolean)).toHaveLength(1);
    expect(second.state.groups).toHaveLength(1);
    expect(second.group.memberIds).toEqual([ITEM_A, ITEM_B]);
    expect(second.state.revision).toBe(2);
    expect(mockWorkspace.itemGroupsRevision).toBe(2);
  });

  it('does not increment the revision when the item is already in the match', async () => {
    seedGroups([
      group('grp-existing', 'Build Team', 'categorical-2', [ITEM_A]),
    ]);

    const result = await assignCloudItemToNamedGroup(USER_ID, WORKSPACE_ID, {
      itemId: ITEM_A,
      name: 'build team',
    });

    expect(result.created).toBe(false);
    expect(result.state.revision).toBe(0);
    expect(mockWorkspace.itemGroupsRevision).toBe(0);
  });

  it('refuses to create a group when the group limit is full', async () => {
    seedGroups(
      Array.from({ length: 100 }, (_, index) => ({
        ...group(`grp-full-${index}`, `Existing ${index}`, 'neutral', []),
        keepWhenEmpty: true,
      })),
    );

    await expect(
      assignCloudItemToNamedGroup(USER_ID, WORKSPACE_ID, {
        itemId: ITEM_A,
        name: 'One too many',
      }),
    ).rejects.toMatchObject({ code: 'group_limit' });
    expect(mockWorkspace.itemGroupsRevision).toBe(0);
  });

  it('refuses unsupported stored metadata without rewriting it', async () => {
    mockWorkspace.itemGroups = { version: 2, groups: [] };

    await expect(
      assignCloudItemToNamedGroup(USER_ID, WORKSPACE_ID, {
        itemId: ITEM_A,
        name: 'Active group',
      }),
    ).rejects.toMatchObject({ code: 'item_groups_unavailable' });
    expect(mockWorkspace.itemGroupsRevision).toBe(0);
  });

  it('refuses non-live items and blank names', async () => {
    mockLiveItemIds = [ITEM_A, ITEM_B, ITEM_C];
    await expect(
      assignCloudItemToNamedGroup(USER_ID, WORKSPACE_ID, {
        itemId: ITEM_D,
        name: 'Active group',
      }),
    ).rejects.toMatchObject({
      code: 'item_unavailable',
    });
    await expect(
      assignCloudItemToNamedGroup(USER_ID, WORKSPACE_ID, {
        itemId: ITEM_A,
        name: '   ',
      }),
    ).rejects.toBeInstanceOf(CloudItemGroupConflictError);
  });
});
