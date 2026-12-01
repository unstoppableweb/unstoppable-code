import { prisma } from '@/lib/prisma';
import { recordPendingBranchRename } from '@/lib/cloud/cloud-worktree-branch-rename';
import { createCloudWorktreeCombineService } from '@/lib/cloud/cloud-worktree-combine';
import {
  hashCloudWorktreeEffectiveSpec,
  parseCloudWorktreeEffectiveSpec,
} from '@/lib/cloud/cloud-worktree-effective-spec';
import {
  claimCloudWorktree,
  findCloudWorktreeClaim,
} from '@/lib/cloud/cloud-worktree-store';
import {
  buildCloudWorktreeSpec,
  hashCloudWorktreeSpec,
  parseCloudWorktreeSpec,
  type CloudWorktreeProvisioningSpecV1,
  type ResolvedCheckout,
} from '@/lib/cloud/cloud-worktree-spec';

jest.mock('@/lib/prisma', () => ({
  prisma: {
    $transaction: jest.fn(),
    cloudWorktree: { findUnique: jest.fn() },
    cloudWorktreeCombine: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
    },
    cloudWorkspaceRepository: { findMany: jest.fn() },
  },
}));

jest.mock('@/lib/github/cloud-connection', () => ({}));
jest.mock('@/lib/github/app-client', () => ({}));
jest.mock('@/lib/cloud/cloud-service', () => ({}));

const IDS = {
  workspace: '123e4567-e89b-12d3-a456-426614174000',
  template: '223e4567-e89b-12d3-a456-426614174000',
  repository: '323e4567-e89b-12d3-a456-426614174000',
  coreMount: '423e4567-e89b-12d3-a456-426614174000',
  worktree: '523e4567-e89b-12d3-a456-426614174000',
  chat: '623e4567-e89b-12d3-a456-426614174000',
  combine: '723e4567-e89b-12d3-a456-426614174000',
  destination: '823e4567-e89b-12d3-a456-426614174000',
  retainedCoreProject: '923e4567-e89b-12d3-a456-426614174000',
  addedRepository: 'a23e4567-e89b-12d3-a456-426614174000',
  addedCoreMount: 'b23e4567-e89b-12d3-a456-426614174000',
};

const LEGACY_CHECKOUT: ResolvedCheckout = {
  kind: 'new-branch',
  newBranch: 'canopy/task-123',
  baseRef: 'main',
  baseSha: 'a'.repeat(40),
};

const EXISTING_CHECKOUT: ResolvedCheckout = {
  kind: 'existing-branch',
  branchName: 'release/2026',
  baseRef: 'main',
  baseSha: 'b'.repeat(40),
};

const LEGACY_SPEC = {
  version: 1,
  workspaceExternalId: IDS.workspace,
  templateId: IDS.template,
  templateRevision: 1,
  manifestCommitSha: 'c'.repeat(40),
  workspaceRuntime: 'SHARED_AGENT',
  envPlaintext: { IS_UNSTOPPABLE_CLOUD_SANDBOX: '1' },
  ports: null,
  mounts: [
    {
      workspaceRepositoryExternalId: IDS.repository,
      templateProjectId: IDS.coreMount,
      checkout: LEGACY_CHECKOUT,
    },
  ],
} satisfies CloudWorktreeProvisioningSpecV1;

function buildSpec(
  checkout: ResolvedCheckout,
): CloudWorktreeProvisioningSpecV1 {
  return buildCloudWorktreeSpec({
    workspace: {
      externalId: IDS.workspace,
      coreSandboxTemplateId: IDS.template,
      sandboxTemplateRevision: 1,
      manifestCommitSha: 'c'.repeat(40),
    },
    repositories: [
      {
        externalId: IDS.repository,
        coreMountId: IDS.coreMount,
        checkout,
      },
    ],
    ports: null,
  });
}

const mockTransaction = {
  $queryRaw: jest.fn(),
  cloudWorktree: {
    findUnique: jest.fn(),
    create: jest.fn(),
  },
  cloudWorkspace: { findUnique: jest.fn() },
  cloudWorkspaceRepository: { findMany: jest.fn() },
  cloudChat: { findUnique: jest.fn() },
  cloudWorktreeRepository: { create: jest.fn(), findMany: jest.fn() },
};

const mockPrisma = prisma as unknown as {
  $transaction: jest.Mock;
  cloudWorktree: { findUnique: jest.Mock };
  cloudWorktreeCombine: {
    findUnique: jest.Mock;
    updateMany: jest.Mock;
  };
};

function prepareClaimMocks(): void {
  jest.clearAllMocks();
  mockTransaction.$queryRaw.mockResolvedValue(undefined);
  mockTransaction.cloudWorkspace.findUnique.mockResolvedValue({
    externalId: IDS.workspace,
    executionKind: 'REPOSITORY',
    repositoryProvisioningState: 'READY',
    coreSandboxTemplateId: IDS.template,
    sandboxTemplateRevision: 1,
    manifestCommitSha: 'c'.repeat(40),
    compositionHash: null,
    archivedAt: null,
    purgedAt: null,
  });
  mockTransaction.cloudWorkspaceRepository.findMany.mockResolvedValue([
    {
      id: 51,
      externalId: IDS.repository,
      coreMountId: IDS.coreMount,
      subdirectoryName: 'workspace',
      ordinal: 0,
    },
  ]);
  mockTransaction.cloudChat.findUnique.mockResolvedValue(null);
  mockTransaction.cloudWorktreeRepository.findMany.mockResolvedValue([]);
  mockTransaction.cloudWorktree.findUnique.mockImplementation(
    (query: { where: Record<string, number | string> }) =>
      'id' in query.where ? { id: 71 } : null,
  );
  mockTransaction.cloudWorktree.create.mockResolvedValue({ id: 71 });
  mockPrisma.$transaction.mockImplementation(
    (callback: (tx: unknown) => unknown) => callback(mockTransaction),
  );
}

function claimInput(checkout: ResolvedCheckout) {
  const spec = buildSpec(checkout);
  const createCheckout =
    checkout.kind === 'new-branch'
      ? {
          kind: checkout.kind,
          branchName: checkout.newBranch,
          baseBranch: checkout.baseRef,
        }
      : {
          kind: checkout.kind,
          branchName: checkout.branchName,
        };
  return {
    workspaceId: 41,
    externalId: IDS.worktree,
    requestHash: 'd'.repeat(64),
    createRequest: {
      externalId: IDS.worktree,
      checkout: createCheckout,
      chatDefaults: {},
    },
    rootChatExternalId: IDS.chat,
    label: null,
    spec,
    specHash: hashCloudWorktreeSpec(spec),
    repositories: [
      {
        workspaceRepositoryId: 51,
        coreMountId: IDS.coreMount,
        checkout,
      },
    ],
  };
}

describe('existing-branch cloud worktree persistence', () => {
  test('keeps the canonical hash of a stored V1 new-branch spec fixed', () => {
    const parsed = parseCloudWorktreeSpec(LEGACY_SPEC);
    if (parsed === null) throw new Error('legacy V1 spec did not parse');
    expect(parsed).toEqual(LEGACY_SPEC);
    expect(hashCloudWorktreeSpec(parsed)).toBe(
      'a897c0e92cc7653f7f2fe0c14f0e1cc2bd29eb6c0d0bb0a874edee9b9f6fdb38',
    );
  });

  test('builds and round-trips old and existing-branch V1 checkout shapes', () => {
    const oldSpec = buildSpec(LEGACY_CHECKOUT);
    const existingSpec = buildSpec(EXISTING_CHECKOUT);

    expect(parseCloudWorktreeSpec(oldSpec)).toEqual(oldSpec);
    expect(existingSpec.mounts[0]?.checkout).toEqual(EXISTING_CHECKOUT);
    expect(parseCloudWorktreeSpec(existingSpec)).toEqual(existingSpec);
    expect(hashCloudWorktreeSpec(oldSpec)).toBe(
      hashCloudWorktreeSpec(LEGACY_SPEC),
    );
  });

  test.each([
    { ...EXISTING_CHECKOUT, branchName: 'bad branch' },
    { ...EXISTING_CHECKOUT, newBranch: 'extra-key' },
    { ...EXISTING_CHECKOUT, baseSha: 'short-sha' },
    { ...LEGACY_CHECKOUT, branchName: 'extra-key' },
    { ...EXISTING_CHECKOUT, kind: 'unknown-checkout' },
  ])('rejects malformed or mixed resolved checkout shapes: %j', (checkout) => {
    expect(
      parseCloudWorktreeSpec({
        ...LEGACY_SPEC,
        mounts: [{ ...LEGACY_SPEC.mounts[0], checkout }],
      }),
    ).toBeNull();
  });

  test.each([LEGACY_CHECKOUT, EXISTING_CHECKOUT])(
    'stores, claims, replays and reads back %s checkout',
    async (checkout) => {
      prepareClaimMocks();
      const input = claimInput(checkout);
      const created = await claimCloudWorktree(input as never);

      expect(created.kind).toBe('created');
      const savedWorktree = mockTransaction.cloudWorktree.create.mock
        .calls[0]?.[0]?.data as Record<string, unknown>;
      const storedSpec = savedWorktree.provisioningSpec;
      expect(parseCloudWorktreeSpec(storedSpec)).toEqual(input.spec);
      expect(savedWorktree.provisioningSpecHash).toBe(input.specHash);
      expect(savedWorktree.createRequest).toEqual(input.createRequest);

      const savedRepository = mockTransaction.cloudWorktreeRepository.create
        .mock.calls[0]?.[0]?.data as Record<string, unknown>;
      expect(savedRepository).toMatchObject({
        checkoutKind:
          checkout.kind === 'new-branch' ? 'NEW_BRANCH' : 'EXISTING_BRANCH',
        branchName:
          checkout.kind === 'new-branch'
            ? checkout.newBranch
            : checkout.branchName,
        baseBranch: checkout.baseRef,
        baseSha: checkout.baseSha,
      });

      const replayRow = {
        cloudWorkspaceId: input.workspaceId,
        createRequestHash: input.requestHash,
      };
      mockTransaction.cloudWorktree.findUnique.mockImplementation(
        (query: { where: Record<string, number | string> }) =>
          'externalId' in query.where ? replayRow : { id: 71 },
      );
      const replayed = await claimCloudWorktree(input as never);
      expect(replayed.kind).toBe('replayed');

      mockPrisma.cloudWorktree.findUnique.mockResolvedValue(replayRow);
      const preflightReplay = await findCloudWorktreeClaim(
        input.workspaceId,
        input.externalId,
        input.requestHash,
      );
      expect(preflightReplay?.kind).toBe('replayed');
    },
  );

  test.each([
    { ...EXISTING_CHECKOUT, branchName: 'release/other' },
    { ...EXISTING_CHECKOUT, baseRef: 'different-default' },
    { ...EXISTING_CHECKOUT, baseSha: 'd'.repeat(40) },
    LEGACY_CHECKOUT,
  ])(
    'claim equality includes every existing checkout field: %j',
    async (checkout) => {
      prepareClaimMocks();
      const input = claimInput(EXISTING_CHECKOUT);
      const mismatched = {
        ...input,
        repositories: [
          {
            ...input.repositories[0],
            checkout,
          },
        ],
      };

      await expect(claimCloudWorktree(mismatched as never)).rejects.toThrow(
        'Cloud worktree repositories must match the spec.',
      );
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    },
  );

  test('retains an existing source mount while added mounts stay new branches', () => {
    const effective = {
      version: 1,
      combineExternalId: IDS.combine,
      workspaceExternalId: IDS.destination,
      originalSpecHash: 'e'.repeat(64),
      compositionHash: 'f'.repeat(64),
      ports: null,
      mounts: [
        {
          workspaceRepositoryExternalId: IDS.repository,
          mountPath: 'workspace',
          origin: 'source',
          templateProjectId: IDS.coreMount,
          coreProjectId: IDS.retainedCoreProject,
          checkout: EXISTING_CHECKOUT,
        },
        {
          workspaceRepositoryExternalId: IDS.addedRepository,
          mountPath: 'repo-added',
          origin: 'added',
          templateProjectId: IDS.addedCoreMount,
          coreProjectId: IDS.addedCoreMount,
          checkout: LEGACY_CHECKOUT,
        },
      ],
    };
    const parsed = parseCloudWorktreeEffectiveSpec(effective);
    expect(parsed).toEqual(effective);
    if (parsed === null) throw new Error('effective spec did not parse');
    expect(hashCloudWorktreeEffectiveSpec(parsed)).toHaveLength(64);

    const invalidAddition = {
      ...effective,
      mounts: [
        effective.mounts[0],
        { ...effective.mounts[1], checkout: EXISTING_CHECKOUT },
      ],
    };
    expect(parseCloudWorktreeEffectiveSpec(invalidAddition)).toBeNull();
  });

  test('reads a frozen combine plan with an existing-branch retained mount', async () => {
    jest.clearAllMocks();
    const plan = {
      version: 2,
      sandboxId: IDS.template,
      branch: 'canopy/task-456',
      destinationCompositionHash: 'f'.repeat(64),
      expectedMountIds: [IDS.retainedCoreProject],
      retained: [
        {
          worktreeRepositoryId: 51,
          destinationRepositoryId: 52,
          destinationRepositoryExternalId: IDS.repository,
          mountPath: 'workspace',
          ordinal: 0,
          coreRepoId: IDS.retainedCoreProject,
          coreProjectId: IDS.retainedCoreProject,
          templateProjectId: IDS.coreMount,
          checkout: EXISTING_CHECKOUT,
        },
      ],
      additions: [
        {
          destinationRepositoryId: 53,
          destinationRepositoryExternalId: IDS.addedRepository,
          mountPath: 'repo-added',
          ordinal: 1,
          coreProjectId: IDS.addedCoreMount,
          templateProjectId: IDS.addedCoreMount,
          baseRef: 'main',
          baseSha: 'a'.repeat(40),
        },
      ],
    };
    const row: Record<string, unknown> = {
      id: 91,
      externalId: IDS.combine,
      account: { userId: 7, coreContextAccountId: 'context-account' },
      worktree: { externalId: IDS.worktree },
      worktreeId: 61,
      phase: 'FENCED',
      revision: 1,
      leaseToken: null,
      leaseExpiresAt: null,
      decision: null,
      errorCode: null,
      destinationWorkspaceExternalId: IDS.destination,
      destinationWorkspaceId: 62,
      sourceWorkspaceId: 41,
      plan,
      coreOperationId: 'core-operation',
      commitDigest: 'commit-digest',
      cancelDigest: 'cancel-digest',
      createdDestination: false,
    };
    mockPrisma.cloudWorktreeCombine.findUnique.mockResolvedValue(row);
    mockPrisma.cloudWorktreeCombine.updateMany.mockImplementation(
      (query: { data: Record<string, unknown> }) => {
        if (typeof query.data.leaseToken === 'string') {
          row.leaseToken = query.data.leaseToken;
        } else if (query.data.leaseToken === null) {
          row.leaseToken = null;
        }
        return Promise.resolve({ count: 1 });
      },
    );
    mockPrisma.cloudWorktree.findUnique.mockResolvedValue({
      executionClaims: null,
    });
    const getSandboxMembershipOperation = jest
      .fn()
      .mockResolvedValue({ state: 'DRAINING' });
    const service = createCloudWorktreeCombineService({
      core: {
        getSandboxMembershipOperation,
      } as never,
      composition: {} as never,
      enabled: () => true,
      now: () => new Date('2026-11-04T12:00:00Z'),
      readWorktree: async () => null,
    });

    await service.read(7, IDS.worktree, IDS.combine);

    expect(getSandboxMembershipOperation).toHaveBeenCalledWith(
      'context-account',
      IDS.template,
      'core-operation',
    );
  });

  test.each(['request', 'original-mount', 'effective-mount'])(
    'does not request automatic renaming for an existing checkout via %s',
    async (source) => {
      prepareClaimMocks();
      const suggestBranchName = jest.fn().mockResolvedValue('new-task-name');
      mockPrisma.cloudWorktree.findUnique.mockResolvedValue({
        createRequest: {
          checkout: {
            kind: source === 'request' ? 'existing-branch' : 'new-branch',
          },
        },
        provisioningSpec: buildSpec(EXISTING_CHECKOUT),
        effectiveSpec:
          source === 'effective-mount'
            ? {
                version: 1,
                combineExternalId: IDS.combine,
                workspaceExternalId: IDS.destination,
                originalSpecHash: 'e'.repeat(64),
                compositionHash: 'f'.repeat(64),
                ports: null,
                mounts: [
                  {
                    workspaceRepositoryExternalId: IDS.repository,
                    mountPath: 'workspace',
                    origin: 'source',
                    templateProjectId: IDS.coreMount,
                    coreProjectId: IDS.retainedCoreProject,
                    checkout: EXISTING_CHECKOUT,
                  },
                  {
                    workspaceRepositoryExternalId: IDS.addedRepository,
                    mountPath: 'repo-added',
                    origin: 'added',
                    templateProjectId: IDS.addedCoreMount,
                    coreProjectId: IDS.addedCoreMount,
                    checkout: LEGACY_CHECKOUT,
                  },
                ],
              }
            : null,
        repositories: [
          {
            branchName: EXISTING_CHECKOUT.branchName,
            branchNameLockedReason: null,
            pendingBranchRename: null,
            cloudWorkspaceRepository: { externalId: IDS.repository },
          },
        ],
        purgedAt: null,
        archivedAt: null,
        state: 'READY',
        cloudWorkspace: { archivedAt: null, purgedAt: null },
      });

      await recordPendingBranchRename(IDS.chat, 'A task title', 1, {
        core: {} as never,
        suggestBranchName,
        now: () => new Date('2026-11-04T12:00:00Z'),
        randomSuffix: () => 'abcd',
        sleep: async () => {},
      });

      expect(suggestBranchName).not.toHaveBeenCalled();
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    },
  );
});
