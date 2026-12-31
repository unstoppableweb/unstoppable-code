import type { GitHubVerifiedInstallationRepository } from '../app-client';
import {
  listReviewApprovalRepositories,
  readReviewApprovalPolicy,
  updateReviewApprovalPolicy,
} from '../review-approval-policy-service';

type Row = Record<string, unknown>;

const ORG = '00000000-0000-4000-8000-0000000000aa';
const PERSONAL_ORG = '00000000-0000-4000-8000-0000000000bb';
const [ADMIN, MEMBER, STRANGER, PERSON] = [1, 2, 3, 4].map((id) => ({
  id,
  email: `${id}@example.com`,
}));
const ORG_OWNER = { kind: 'organization' as const, organizationId: ORG };
const PERSONAL = { kind: 'personal' as const };
const DEFAULT = {
  enabled: false,
  minScore: 8,
  repoScope: 'all',
  repositories: [],
};

let policies: Row[];
let organizationConnection: Row | null;
let personalConnections: Map<number, Row>;
let flagOn: boolean;
let repositories: Map<number, GitHubVerifiedInstallationRepository>;
const mockMemberships = new Map([
  [`1:${ORG}`, { orgId: 10, role: 'ADMIN', personalOwnerUserId: null }],
  [`2:${ORG}`, { orgId: 10, role: 'MEMBER', personalOwnerUserId: null }],
  [`4:${PERSONAL_ORG}`, { orgId: 11, role: 'OWNER', personalOwnerUserId: 4 }],
]);

const policyOf = (where: Row) =>
  policies.find((row) =>
    Object.entries(where).every(([key, value]) => row[key] === value),
  );
const mockDb = {
  gitHubReviewApprovalPolicy: {
    findUnique: async ({ where }: { where: Row }) => policyOf(where) ?? null,
    upsert: async (change: { where: Row; create: Row; update: Row }) => {
      const existing = policyOf(change.where);
      if (existing) return Object.assign(existing, change.update);
      policies.push(change.create);
      return change.create;
    },
  },
  organizationGitHubConnection: {
    findUnique: async () => organizationConnection,
  },
  gitHubUserConnection: {
    findUnique: async ({ where }: { where: { userId: number } }) =>
      personalConnections.get(where.userId) ?? null,
  },
};
jest.mock('@/lib/prisma', () => ({
  get prisma() {
    return mockDb;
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
      const membership = mockMemberships.get(`${userId}:${orgExternalId}`);
      if (!membership)
        throw new TeamServiceError(404, 'Organization not found');
      return {
        ...membership,
        orgExternalId,
        orgName: 'Org',
        isPersonal: membership.personalOwnerUserId !== null,
      };
    },
  };
});

const deps = {
  flagEnabled: async () => flagOn,
  getInstallationRepository: async (_installationId: number, id: number) =>
    repositories.get(id) ?? null,
  listPickerPage: async (installationId: number) => ({
    repositories: [],
    repositorySelection: 'all' as const,
    nextCursor: `page of ${installationId}`,
  }),
};
const read = (actor: typeof ADMIN, owner: typeof ORG_OWNER | typeof PERSONAL) =>
  readReviewApprovalPolicy(actor, owner, deps);
const list = (actor: typeof ADMIN, owner: typeof ORG_OWNER | typeof PERSONAL) =>
  listReviewApprovalRepositories(actor, owner, {}, deps);
const save = (
  actor: typeof ADMIN,
  owner: typeof ORG_OWNER | typeof PERSONAL,
  repositoryIds: string[],
  repoScope: 'all' | 'selected' = 'selected',
) =>
  updateReviewApprovalPolicy(
    actor,
    { owner, enabled: true, minScore: 9, repoScope, repositoryIds },
    deps,
  );

const repository = (id: number, owner: string, ownerId: string) => ({
  id,
  fullName: `${owner}/repo-${id}`,
  owner,
  name: `repo-${id}`,
  defaultBranch: 'main',
  private: true,
  archived: false,
  htmlUrl: `https://github.com/${owner}/repo-${id}`,
  ownerId,
});
const personal = (change: Row = {}, githubAccountId = '9001') => ({
  status: 'ACTIVE',
  githubAccountId,
  githubLogin: 'person',
  verifiedGeneration: 2,
  targets: [
    { installationId: '602', accountId: '7000', accountType: 'ORGANIZATION' },
    {
      installationId: '601',
      accountId: '9001',
      accountType: 'USER',
      ...change,
    },
  ].map((target) => ({
    accountLogin: 'login',
    status: 'ACTIVE',
    permissionsApproved: true,
    verificationGeneration: 2,
    ...target,
  })),
});

beforeEach(() => {
  policies = [];
  flagOn = true;
  organizationConnection = {
    installationId: 501,
    status: 'ACTIVE',
    accountLogin: 'acme',
  };
  personalConnections = new Map([[PERSON.id, personal()]]);
  repositories = new Map([
    [101, repository(101, 'acme', '5000')],
    [102, repository(102, 'acme', '5000')],
    [201, repository(201, 'person', '9001')],
    [301, repository(301, 'person-org', '7000')],
  ]);
});

it('an admin sets the organization’s approval rules, and any member reads them', async () => {
  const saved = await save(ADMIN, ORG_OWNER, ['101']);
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
  expect(await read(MEMBER, ORG_OWNER)).toEqual(saved);
  expect(await list(ADMIN, ORG_OWNER)).toMatchObject({
    nextCursor: 'page of 501',
  });
  expect(policies).toMatchObject([
    { organizationId: 10, updatedByUserId: ADMIN.id },
  ]);

  repositories.delete(101);
  const { policy } = await save(ADMIN, ORG_OWNER, ['101', '102'], 'all');
  expect(policy).toMatchObject({
    repoScope: 'all',
    repositories: [{ id: '101', fullName: 'acme/repo-101' }, { id: '102' }],
  });
});

it('members can’t change the rules, and outsiders and personal organizations can’t see them', async () => {
  for (const attempt of [
    () => save(MEMBER, ORG_OWNER, ['101']),
    () => list(MEMBER, ORG_OWNER),
  ])
    await expect(attempt()).rejects.toMatchObject({ status: 403 });
  const personalOrganization = {
    ...ORG_OWNER,
    organizationId: PERSONAL_ORG,
  };
  for (const attempt of [
    () => read(STRANGER, ORG_OWNER),
    () => save(STRANGER, ORG_OWNER, ['101']),
    () => list(STRANGER, ORG_OWNER),
    () => read(PERSON, personalOrganization),
    () => save(PERSON, personalOrganization, []),
  ])
    await expect(attempt()).rejects.toMatchObject({ status: 404 });
  expect(policies).toEqual([]);
});

it('a person’s own rules are theirs alone', async () => {
  personalConnections.set(STRANGER.id, personal({}, '1234'));
  await save(PERSON, PERSONAL, ['201']);
  expect((await read(PERSON, PERSONAL)).policy.enabled).toBe(true);
  expect((await read(STRANGER, PERSONAL)).policy).toEqual(DEFAULT);
});

it('a person picks repositories from their own GitHub account only', async () => {
  expect(await list(PERSON, PERSONAL)).toMatchObject({
    nextCursor: 'page of 601',
  });
  for (const unusable of [
    { permissionsApproved: false },
    { verificationGeneration: 1 },
    { status: 'SUSPENDED' },
  ]) {
    personalConnections.set(PERSON.id, personal(unusable));
    expect(await list(PERSON, PERSONAL)).toEqual({
      repositories: [],
      repositorySelection: null,
      nextCursor: null,
    });
  }
  expect((await save(PERSON, PERSONAL, [])).policy.enabled).toBe(true);
});

it.each([
  ['one the app can’t reach', ADMIN, ORG_OWNER, ['999']],
  ['one of a GitHub organization, for a person', PERSON, PERSONAL, ['301']],
  [
    'more than 200',
    ADMIN,
    ORG_OWNER,
    Array.from({ length: 201 }, (_, index) => String(index + 1)),
  ],
])('refuses %s, naming no repository', async (_what, actor, owner, ids) => {
  if (ids.length > 1)
    for (const id of ids)
      repositories.set(Number(id), repository(Number(id), 'acme', '5000'));
  const error: unknown = await save(actor, owner, ids).catch(
    (caught: unknown) => caught,
  );
  expect(error).toMatchObject({
    status: 400,
    details: { code: 'invalid_repository' },
  });
  expect(JSON.stringify(error)).not.toMatch(/999|301/);
  expect(policies).toEqual([]);
});

it('nothing can be changed while the feature is off or GitHub is not connected', async () => {
  const refused = async (code: string) => {
    for (const [actor, owner] of [
      [ADMIN, ORG_OWNER],
      [PERSON, PERSONAL],
    ] as const)
      for (const attempt of [
        () => save(actor, owner, []),
        () => list(actor, owner),
      ])
        await expect(attempt()).rejects.toMatchObject({ details: { code } });
  };
  flagOn = false;
  await refused('unavailable');
  const unset = { policy: DEFAULT, scopeLabel: null };
  expect(await read(ADMIN, ORG_OWNER)).toEqual({ available: false, ...unset });
  flagOn = true;
  organizationConnection = null;
  personalConnections.clear();
  await refused('not_connected');
  expect(await read(MEMBER, ORG_OWNER)).toEqual({ available: true, ...unset });
});

it('rules stop applying once another GitHub account or installation is connected', async () => {
  await save(ADMIN, ORG_OWNER, ['101']);
  await save(PERSON, PERSONAL, ['201']);
  organizationConnection = { ...organizationConnection, installationId: 502 };
  personalConnections.set(PERSON.id, personal({}, '4444'));
  expect((await read(ADMIN, ORG_OWNER)).policy).toEqual(DEFAULT);
  expect((await read(PERSON, PERSONAL)).policy).toEqual(DEFAULT);
});
