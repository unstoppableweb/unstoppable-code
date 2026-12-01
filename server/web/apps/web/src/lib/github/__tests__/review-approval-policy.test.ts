// The code review approval policy, shared by organizations and people:
// per-owner authorization, the personal repository source and target
// usability, validation, the flag and connection gates, and the binding of a
// saved policy to the GitHub account it was set for.

import type { GitHubRepositoryPickerPage } from '@canopy/protocol/settings';
import type { GitHubVerifiedInstallationRepository } from '../app-client';

interface PolicyRow {
  organizationId?: number;
  userId?: number;
  enabled: boolean;
  minScore: number;
  repoScope: 'ALL' | 'SELECTED';
  repositories: unknown;
  boundGitHubAccount: string;
  updatedByUserId: number;
}

const db = {
  policies: [] as PolicyRow[],
  orgConnections: new Map<
    number,
    { installationId: number; status: string; accountLogin: string }
  >(),
  userConnections: new Map<number, Record<string, unknown>>(),
  memberships: new Map<
    string,
    { orgId: number; role: 'OWNER' | 'ADMIN' | 'MEMBER'; isPersonal: boolean }
  >(),
};

function findPolicy(where: { organizationId?: number; userId?: number }) {
  return db.policies.find((row) =>
    where.organizationId !== undefined
      ? row.organizationId === where.organizationId
      : row.userId === where.userId,
  );
}

jest.mock('@/lib/prisma', () => ({
  prisma: {
    gitHubReviewApprovalPolicy: {
      findUnique: async (args: {
        where: { organizationId?: number; userId?: number };
      }) => findPolicy(args.where) ?? null,
      upsert: async (args: {
        where: { organizationId?: number; userId?: number };
        create: PolicyRow;
        update: Partial<PolicyRow>;
      }) => {
        const existing = findPolicy(args.where);
        if (existing) return Object.assign(existing, args.update);
        db.policies.push({ ...args.create });
        return args.create;
      },
    },
    organizationGitHubConnection: {
      findUnique: async (args: { where: { organizationId: number } }) =>
        db.orgConnections.get(args.where.organizationId) ?? null,
    },
    gitHubUserConnection: {
      findUnique: async (args: { where: { userId: number } }) =>
        db.userConnections.get(args.where.userId) ?? null,
    },
  },
}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/teams/team-service', () => {
  const { TeamServiceError } = jest.requireActual<
    typeof import('@/lib/teams/team-permissions')
  >('@/lib/teams/team-permissions');
  return {
    TeamServiceError,
    requireMembership: async (userId: number, orgExternalId: string) => {
      const membership = db.memberships.get(`${userId}:${orgExternalId}`);
      if (!membership)
        throw new TeamServiceError(404, 'Organization not found');
      return {
        ...membership,
        orgExternalId,
        orgName: 'Org',
        personalOwnerUserId: membership.isPersonal ? userId : null,
      };
    },
  };
});
jest.mock('@/lib/feature-flags/github-app-reviews', () => ({
  isGitHubAppReviewsEnabledFor: async () => true,
}));

import {
  listReviewApprovalRepositories,
  readReviewApprovalPolicy,
  updateReviewApprovalPolicy,
  type ReviewApprovalPolicyDeps,
} from '../review-approval-policy-service';

const ORG = '00000000-0000-4000-8000-0000000000aa';
const PERSONAL_ORG = '00000000-0000-4000-8000-0000000000bb';
const ORG_ID = 10;
const ADMIN = { id: 1, email: 'admin@example.com' };
const MEMBER = { id: 2, email: 'member@example.com' };
const STRANGER = { id: 3, email: 'stranger@example.com' };
const PERSON = { id: 4, email: 'person@example.com' };
const ORG_OWNER = { kind: 'organization' as const, organizationId: ORG };
const PERSONAL = { kind: 'personal' as const };

function repository(
  id: number,
  owner: string,
  ownerId: string,
): GitHubVerifiedInstallationRepository {
  return {
    id,
    fullName: `${owner}/repo-${id}`,
    owner,
    name: `repo-${id}`,
    defaultBranch: 'main',
    private: true,
    archived: false,
    htmlUrl: `https://github.com/${owner}/repo-${id}`,
    ownerId,
  };
}

const repositories = new Map<number, GitHubVerifiedInstallationRepository>([
  [101, repository(101, 'acme', '5000')],
  [102, repository(102, 'acme', '5000')],
  [201, repository(201, 'person', '9001')],
  [301, repository(301, 'person-org', '7000')],
]);

let lookups: { installationId: number; id: number }[] = [];
let listed: number[] = [];

const deps: Partial<ReviewApprovalPolicyDeps> = {
  flagEnabled: async () => true,
  getInstallationRepository: async (installationId, id) => {
    lookups.push({ installationId, id });
    return repositories.get(id) ?? null;
  },
  listPickerPage: async (
    installationId,
  ): Promise<GitHubRepositoryPickerPage> => {
    listed.push(installationId);
    return { repositories: [], repositorySelection: 'all', nextCursor: null };
  },
};

function personalConnection(
  overrides: Record<string, unknown> = {},
  target: Record<string, unknown> = {},
) {
  return {
    status: 'ACTIVE',
    githubAccountId: '9001',
    githubLogin: 'person',
    verifiedGeneration: 2,
    targets: [
      {
        installationId: '601',
        accountId: '9001',
        accountLogin: 'person',
        accountType: 'USER',
        status: 'ACTIVE',
        permissionsApproved: true,
        verificationGeneration: 2,
        ...target,
      },
      {
        installationId: '602',
        accountId: '7000',
        accountLogin: 'person-org',
        accountType: 'ORGANIZATION',
        status: 'ACTIVE',
        permissionsApproved: true,
        verificationGeneration: 2,
      },
    ],
    ...overrides,
  };
}

const update = (overrides: Record<string, unknown> = {}) => ({
  owner: ORG_OWNER,
  enabled: true,
  minScore: 9,
  repoScope: 'selected' as const,
  repositoryIds: ['101'],
  ...overrides,
});

beforeEach(() => {
  db.policies = [];
  db.orgConnections = new Map([
    [ORG_ID, { installationId: 501, status: 'ACTIVE', accountLogin: 'acme' }],
  ]);
  db.userConnections = new Map([[PERSON.id, personalConnection()]]);
  db.memberships = new Map([
    [`${ADMIN.id}:${ORG}`, { orgId: ORG_ID, role: 'ADMIN', isPersonal: false }],
    [
      `${MEMBER.id}:${ORG}`,
      { orgId: ORG_ID, role: 'MEMBER', isPersonal: false },
    ],
    [
      `${PERSON.id}:${PERSONAL_ORG}`,
      { orgId: 11, role: 'OWNER', isPersonal: true },
    ],
  ]);
  lookups = [];
  listed = [];
});

describe('authorization', () => {
  it('lets an admin save and any member read the organization policy', async () => {
    const saved = await updateReviewApprovalPolicy(ADMIN, update(), deps);
    expect(saved).toEqual({
      available: true,
      policy: {
        enabled: true,
        minScore: 9,
        repoScope: 'selected',
        repositories: [{ id: '101', fullName: 'acme/repo-101' }],
      },
      scopeLabel: 'acme',
    });
    expect(db.policies[0]).toMatchObject({
      organizationId: ORG_ID,
      boundGitHubAccount: '501',
      updatedByUserId: ADMIN.id,
    });
    expect(await readReviewApprovalPolicy(MEMBER, ORG_OWNER, deps)).toEqual(
      saved,
    );
  });

  it('refuses a member update and repository listing', async () => {
    await expect(
      updateReviewApprovalPolicy(MEMBER, update(), deps),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      listReviewApprovalRepositories(MEMBER, ORG_OWNER, {}, deps),
    ).rejects.toMatchObject({ status: 403 });
    expect(db.policies).toHaveLength(0);
  });

  it('answers a non-member and a Personal organization as unknown', async () => {
    await expect(
      readReviewApprovalPolicy(STRANGER, ORG_OWNER, deps),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      updateReviewApprovalPolicy(STRANGER, update(), deps),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      readReviewApprovalPolicy(
        PERSON,
        { kind: 'organization', organizationId: PERSONAL_ORG },
        deps,
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("keeps one person's policy apart from another's", async () => {
    await updateReviewApprovalPolicy(
      PERSON,
      update({ owner: PERSONAL, repositoryIds: ['201'] }),
      deps,
    );
    db.userConnections.set(
      STRANGER.id,
      personalConnection({ githubAccountId: '1234', githubLogin: 'stranger' }),
    );
    expect(
      (await readReviewApprovalPolicy(STRANGER, PERSONAL, deps)).policy.enabled,
    ).toBe(false);
    expect(
      (await readReviewApprovalPolicy(PERSON, PERSONAL, deps)).policy.enabled,
    ).toBe(true);
  });
});

describe('personal repositories', () => {
  it('lists only the installation on the person’s own account', async () => {
    await listReviewApprovalRepositories(PERSON, PERSONAL, {}, deps);
    expect(listed).toEqual([601]);
  });

  it('lists nothing, and still saves, without a usable own-account target', async () => {
    db.userConnections.set(
      PERSON.id,
      personalConnection({}, { permissionsApproved: false }),
    );
    expect(
      await listReviewApprovalRepositories(PERSON, PERSONAL, {}, deps),
    ).toEqual({
      repositories: [],
      repositorySelection: null,
      nextCursor: null,
    });
    expect(listed).toEqual([]);
    await updateReviewApprovalPolicy(
      PERSON,
      update({ owner: PERSONAL, repositoryIds: [] }),
      deps,
    );
    expect(db.policies[0]).toMatchObject({
      userId: PERSON.id,
      boundGitHubAccount: '9001',
    });
  });

  it.each([
    ['a stale verification generation', { verificationGeneration: 1 }],
    ['a suspended target', { status: 'SUSPENDED' }],
  ])('does not use %s', async (_label, target) => {
    db.userConnections.set(PERSON.id, personalConnection({}, target));
    await listReviewApprovalRepositories(PERSON, PERSONAL, {}, deps);
    expect(listed).toEqual([]);
  });

  it('refuses a repository on a GitHub organization the person belongs to', async () => {
    await expect(
      updateReviewApprovalPolicy(
        PERSON,
        update({ owner: PERSONAL, repositoryIds: ['301'] }),
        deps,
      ),
    ).rejects.toMatchObject({
      status: 400,
      details: { code: 'invalid_repository' },
    });
  });
});

describe('validation', () => {
  it('refuses an id outside the owner’s installation, naming no repository', async () => {
    const error: unknown = await updateReviewApprovalPolicy(
      ADMIN,
      update({ repositoryIds: ['999'] }),
      deps,
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      status: 400,
      details: { code: 'invalid_repository' },
    });
    expect(JSON.stringify(error)).not.toContain('999');
  });

  it('refuses more than 200 distinct ids', async () => {
    const ids = Array.from({ length: 201 }, (_, index) => String(index + 1));
    await expect(
      updateReviewApprovalPolicy(ADMIN, update({ repositoryIds: ids }), deps),
    ).rejects.toMatchObject({
      details: { code: 'invalid_repository' },
    });
    expect(lookups).toEqual([]);
  });

  it('keeps stored ids with their stored names without a lookup', async () => {
    await updateReviewApprovalPolicy(
      ADMIN,
      update({ repositoryIds: ['101'] }),
      deps,
    );
    lookups = [];
    const saved = await updateReviewApprovalPolicy(
      ADMIN,
      update({ repositoryIds: ['101', '102'], repoScope: 'all' }),
      deps,
    );
    expect(lookups).toEqual([{ installationId: 501, id: 102 }]);
    // Switching to All keeps the selection.
    expect(saved.policy.repoScope).toBe('all');
    expect(saved.policy.repositories.map((repo) => repo.id)).toEqual([
      '101',
      '102',
    ]);
  });
});

describe('gates', () => {
  it('reads as unavailable with the default policy, and refuses writes, while the flag is off', async () => {
    const off = { ...deps, flagEnabled: async () => false };
    expect(await readReviewApprovalPolicy(ADMIN, ORG_OWNER, off)).toEqual({
      available: false,
      policy: {
        enabled: false,
        minScore: 8,
        repoScope: 'all',
        repositories: [],
      },
      scopeLabel: null,
    });
    await expect(
      updateReviewApprovalPolicy(ADMIN, update(), off),
    ).rejects.toMatchObject({ details: { code: 'unavailable' } });
    await expect(
      listReviewApprovalRepositories(ADMIN, ORG_OWNER, {}, off),
    ).rejects.toMatchObject({
      details: { code: 'unavailable' },
    });
  });

  it('reads without a connection, and refuses writes as not_connected', async () => {
    db.orgConnections.clear();
    expect(
      await readReviewApprovalPolicy(MEMBER, ORG_OWNER, deps),
    ).toMatchObject({ available: true, scopeLabel: null });
    await expect(
      updateReviewApprovalPolicy(ADMIN, update(), deps),
    ).rejects.toMatchObject({ details: { code: 'not_connected' } });
    db.userConnections.delete(PERSON.id);
    await expect(
      listReviewApprovalRepositories(PERSON, PERSONAL, {}, deps),
    ).rejects.toMatchObject({
      details: { code: 'not_connected' },
    });
  });
});

describe('binding', () => {
  it('reads an organization policy as the default after a reconnect to another installation', async () => {
    await updateReviewApprovalPolicy(ADMIN, update(), deps);
    db.orgConnections.set(ORG_ID, {
      installationId: 502,
      status: 'ACTIVE',
      accountLogin: 'acme',
    });
    expect(
      (await readReviewApprovalPolicy(ADMIN, ORG_OWNER, deps)).policy,
    ).toEqual({
      enabled: false,
      minScore: 8,
      repoScope: 'all',
      repositories: [],
    });
  });

  it('reads a personal policy as the default after a reconnect to another GitHub account', async () => {
    await updateReviewApprovalPolicy(
      PERSON,
      update({ owner: PERSONAL, repositoryIds: ['201'] }),
      deps,
    );
    db.userConnections.set(
      PERSON.id,
      personalConnection({ githubAccountId: '4444' }),
    );
    expect(
      (await readReviewApprovalPolicy(PERSON, PERSONAL, deps)).policy.enabled,
    ).toBe(false);
  });
});
