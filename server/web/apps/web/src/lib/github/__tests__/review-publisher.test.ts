// Packaged code reviews posted as the GitHub App, with optional approval: the
// review publisher (owner resolution, the approval decision table, the review
// POST fallbacks, superseded approvals, thread resolution and idempotent
// replay) and the `core.pullRequest.review.publish` web core handler. GitHub
// is stubbed at `fetch`, so the App client's review writers run for real.

import { generateKeyPairSync } from 'node:crypto';
import type { ReviewPublishResult } from '@canopy/protocol/canopy-core';

// --- In-memory database -----------------------------------------------------

interface PublicationRow {
  id: number;
  requestedByUserId: number;
  idempotencyKeyHash: string;
  state: 'PENDING' | 'PUBLISHED' | 'FAILED';
  organizationId: number | null;
  userId: number | null;
  installationId: string;
  repoId: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  reviewId: string | null;
  reviewUrl: string | null;
  event: 'COMMENT' | 'APPROVE' | null;
  reviewedHead: string | null;
  approvalReason: string | null;
  executionRef: string | null;
  dismissedAt: Date | null;
  result: unknown;
}

interface PolicyRow {
  organizationId?: number;
  userId?: number;
  enabled: boolean;
  minScore: number;
  repoScope: 'ALL' | 'SELECTED';
  repositories: unknown;
  boundGitHubAccount: string;
}

const db = {
  publications: [] as PublicationRow[],
  policies: [] as PolicyRow[],
  orgConnections: new Map<
    number,
    {
      installationId: number;
      status: 'ACTIVE' | 'SUSPENDED';
      accountLogin: string;
    }
  >(),
  userConnections: new Map<number, Record<string, unknown>>(),
  memberships: new Map<
    string,
    { orgId: number; role: string; isPersonal: boolean }
  >(),
  nextId: 1,
};

function pick<T extends object>(row: T, select?: Record<string, boolean>) {
  if (!select) return { ...row };
  return Object.fromEntries(
    Object.keys(select).map((key) => [
      key,
      (row as Record<string, unknown>)[key],
    ]),
  );
}

function matches(row: PublicationRow, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    const actual = (row as unknown as Record<string, unknown>)[key];
    if (value !== null && typeof value === 'object' && 'not' in value) {
      return actual !== (value as { not: unknown }).not;
    }
    return actual === value;
  });
}

jest.mock('@/lib/prisma', () => ({
  prisma: {
    gitHubReviewPublication: {
      findUnique: async (args: {
        where: {
          requestedByUserId_idempotencyKeyHash: {
            requestedByUserId: number;
            idempotencyKeyHash: string;
          };
        };
        select?: Record<string, boolean>;
      }) => {
        const key = args.where.requestedByUserId_idempotencyKeyHash;
        const row = db.publications.find(
          (candidate) =>
            candidate.requestedByUserId === key.requestedByUserId &&
            candidate.idempotencyKeyHash === key.idempotencyKeyHash,
        );
        return row ? pick(row, args.select) : null;
      },
      create: async (args: { data: Partial<PublicationRow> }) => {
        if (
          db.publications.some(
            (row) =>
              row.requestedByUserId === args.data.requestedByUserId &&
              row.idempotencyKeyHash === args.data.idempotencyKeyHash,
          )
        ) {
          throw Object.assign(new Error('Unique constraint'), {
            code: 'P2002',
          });
        }
        const row = Object.assign(
          {
            id: db.nextId++,
            organizationId: null,
            userId: null,
            reviewId: null,
            reviewUrl: null,
            event: null,
            reviewedHead: null,
            approvalReason: null,
            executionRef: null,
            dismissedAt: null,
            result: null,
          },
          args.data,
        ) as PublicationRow;
        db.publications.push(row);
        return { id: row.id };
      },
      update: async (args: {
        where: { id: number };
        data: Partial<PublicationRow>;
      }) => {
        const row = db.publications.find(
          (candidate) => candidate.id === args.where.id,
        );
        if (!row) throw new Error('missing row');
        Object.assign(row, args.data);
        return row;
      },
      delete: async (args: { where: { id: number } }) => {
        db.publications = db.publications.filter(
          (row) => row.id !== args.where.id,
        );
      },
      findMany: async (args: {
        where: Record<string, unknown>;
        select?: Record<string, boolean>;
      }) =>
        db.publications
          .filter((row) => matches(row, args.where))
          .map((row) => pick(row, args.select)),
    },
    gitHubReviewApprovalPolicy: {
      findUnique: async (args: {
        where: { organizationId?: number; userId?: number };
      }) =>
        db.policies.find((row) =>
          args.where.organizationId !== undefined
            ? row.organizationId === args.where.organizationId
            : row.userId === args.where.userId,
        ) ?? null,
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

const logCalls: unknown[] = [];
jest.mock('@/lib/logger', () => {
  const record =
    (level: string) =>
    (...args: unknown[]): void => {
      logCalls.push([level, ...args]);
    };
  const logger = {
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    debug: record('debug'),
  };
  return { loggerFor: () => logger, logger };
});

let mockFlagOn = true;
jest.mock('@/lib/feature-flags/github-app-reviews', () => ({
  isGitHubAppReviewsEnabledFor: async () => mockFlagOn,
}));

// --- GitHub stub ------------------------------------------------------------

const TOKEN = 'ghs_SECRET_installation_token_value';
const REVIEW_TEXT = 'Review body with a secret phrase: porcupine-lantern';
const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const ORG = '00000000-0000-4000-8000-0000000000aa';
const PERSONAL_ORG = '00000000-0000-4000-8000-0000000000bb';
const ORG_ID = 10;
const ORG_INSTALLATION = 501;
const USER = 7;
const OTHER_USER = 8;
const USER_ACCOUNT = '9001';
const USER_INSTALLATION = '601';
const ORG_TARGET_INSTALLATION = '602';

interface StubRepository {
  id: number;
  owner: string;
  name: string;
  ownerId: number;
  installationId: number;
}

type StubResponse = { status: number; body?: unknown } | 'network';

interface GitHubStub {
  repositories: StubRepository[];
  pr: { state: 'open' | 'closed'; merged: boolean; headSha: string };
  tokenStatus: number;
  reviewResponses: StubResponse[];
  dismissalStatus: number;
  /** Collaborator permission by login: GitHub's user id and permission, or an error status. */
  permissions: Map<
    string,
    { id: number; permission: string; roleName?: string } | number
  >;
  threads: Map<
    string,
    {
      prNumber: number;
      repo: string;
      viewerDidAuthor?: boolean;
      login?: string;
    }
  >;
  calls: { method: string; path: string; body: unknown }[];
}

let stub: GitHubStub;

function json(status: number, body: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function repositoryJson(repository: StubRepository): unknown {
  return {
    id: repository.id,
    full_name: `${repository.owner}/${repository.name}`,
    name: repository.name,
    owner: { login: repository.owner, id: repository.ownerId },
    default_branch: 'main',
    html_url: `https://github.com/${repository.owner}/${repository.name}`,
    private: true,
  };
}

let reviewSeq = 1000;

async function fetchStub(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input.toString());
  const method = init?.method ?? 'GET';
  const path = url.pathname;
  const body: unknown =
    typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
  stub.calls.push({ method, path, body });
  if (
    method === 'POST' &&
    /^\/app\/installations\/\d+\/access_tokens$/.test(path)
  ) {
    return stub.tokenStatus === 201
      ? json(201, {
          token: TOKEN,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        })
      : json(stub.tokenStatus, { message: `stub-error-body ${TOKEN}` });
  }
  let match = /^\/repos\/([^/]+)\/([^/]+)$/.exec(path);
  if (match && method === 'GET') {
    const repository = stub.repositories.find(
      (candidate) =>
        candidate.owner.toLowerCase() === match![1]!.toLowerCase() &&
        candidate.name.toLowerCase() === match![2]!.toLowerCase(),
    );
    return repository ? json(200, repositoryJson(repository)) : json(404, {});
  }
  match = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(path);
  if (match) {
    const repository = stub.repositories.find(
      (candidate) =>
        candidate.owner === match![1] && candidate.name === match![2],
    );
    return repository
      ? json(200, { id: repository.installationId })
      : json(404, {});
  }
  match = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(path);
  if (match && method === 'GET') {
    return json(200, {
      head: { sha: stub.pr.headSha },
      state: stub.pr.state,
      merged: stub.pr.merged,
    });
  }
  match = /^\/repos\/[^/]+\/[^/]+\/collaborators\/([^/]+)\/permission$/.exec(
    path,
  );
  if (match && method === 'GET') {
    const permission = stub.permissions.get(decodeURIComponent(match[1]!));
    if (permission === undefined) return json(404, {});
    if (typeof permission === 'number') return json(permission, {});
    return json(200, {
      permission: permission.permission,
      role_name: permission.roleName ?? permission.permission,
      user: { id: permission.id, login: match[1] },
    });
  }
  if (/\/pulls\/\d+\/reviews$/.test(path) && method === 'POST') {
    const next = stub.reviewResponses.shift() ?? { status: 200 };
    if (next === 'network') throw new TypeError('fetch failed');
    if (next.status !== 200)
      return json(next.status, { message: `stub-error-body ${TOKEN}` });
    const id = reviewSeq++;
    return json(200, {
      id,
      node_id: `PRR_${id}`,
      html_url: `https://github.com/o/r/pull/1#pullrequestreview-${id}`,
    });
  }
  if (/\/pulls\/\d+\/comments$/.test(path) && method === 'POST') {
    return json(201, { id: 1 });
  }
  if (/\/pulls\/\d+\/comments\/\d+\/replies$/.test(path)) {
    return json(201, { id: 2 });
  }
  if (/\/reviews\/\d+\/dismissals$/.test(path)) {
    return json(stub.dismissalStatus, { id: 3 });
  }
  if (path === '/graphql') {
    const request = body as { query: string; variables: { id: string } };
    if (request.query.includes('resolveReviewThread')) {
      return json(200, {
        data: { resolveReviewThread: { thread: { isResolved: true } } },
      });
    }
    const thread = stub.threads.get(request.variables.id);
    return json(200, {
      data: {
        node: thread
          ? {
              pullRequest: {
                number: thread.prNumber,
                repository: { nameWithOwner: thread.repo },
              },
              comments: {
                nodes: [
                  {
                    ...(thread.viewerDidAuthor !== undefined
                      ? { viewerDidAuthor: thread.viewerDidAuthor }
                      : {}),
                    author: {
                      __typename: 'Bot',
                      login: thread.login ?? 'someone',
                    },
                  },
                ],
              },
            }
          : null,
      },
    });
  }
  return json(404, {});
}

// --- Fixtures ---------------------------------------------------------------

const ORG_REPO: StubRepository = {
  id: 111,
  owner: 'acme',
  name: 'widgets',
  ownerId: 5000,
  installationId: ORG_INSTALLATION,
};
const PERSONAL_REPO: StubRepository = {
  id: 222,
  owner: 'alice',
  name: 'dotfiles',
  ownerId: Number(USER_ACCOUNT),
  installationId: Number(USER_INSTALLATION),
};
const PERSONAL_ORG_REPO: StubRepository = {
  id: 333,
  owner: 'alice-org',
  name: 'site',
  ownerId: 7000,
  installationId: Number(ORG_TARGET_INSTALLATION),
};

function personalConnection(overrides: Record<string, unknown> = {}) {
  const target = (
    installationId: string,
    accountId: string,
    accountLogin: string,
    accountType: string,
  ) => ({
    installationId,
    accountId,
    accountLogin,
    accountType,
    status: 'ACTIVE',
    permissionsApproved: true,
    verificationGeneration: 3,
  });
  return {
    status: 'ACTIVE',
    githubAccountId: USER_ACCOUNT,
    githubLogin: 'alice',
    verifiedGeneration: 3,
    targets: [
      target(USER_INSTALLATION, USER_ACCOUNT, 'alice', 'USER'),
      target(ORG_TARGET_INSTALLATION, '7000', 'alice-org', 'ORGANIZATION'),
    ],
    ...overrides,
  };
}

function enablePolicy(
  policy: Partial<PolicyRow> &
    ({ organizationId: number } | { userId: number }),
): void {
  db.policies.push({
    enabled: true,
    minScore: 8,
    repoScope: 'ALL',
    repositories: [],
    boundGitHubAccount:
      'organizationId' in policy ? String(ORG_INSTALLATION) : USER_ACCOUNT,
    ...policy,
  });
}

let keySeq = 0;

function input(
  overrides: Partial<import('../review-publisher').PublishReviewInput> = {},
) {
  keySeq += 1;
  return {
    actor: { userId: USER },
    runOwner: `org:${ORG}`,
    pr: { owner: 'acme', repo: 'widgets', number: 1 },
    reviewedHead: HEAD,
    reviewedUncommitted: false,
    payload: { body: REVIEW_TEXT, comments: [], replies: [] },
    approvalFacts: { verdict: 'pass', score: 9, complete: true },
    executionRef: 'exec-1',
    idempotencyKey: `key-${keySeq}`,
    ...overrides,
  };
}

const APP_SLUG = 'review-publisher-test-app';

const deps = {
  flagEnabled: async () => true,
  sleep: async () => undefined,
};

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let publisher: typeof import('../review-publisher');

beforeAll(async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.GITHUB_APP_ID = '12345';
  process.env.GITHUB_APP_SLUG = APP_SLUG;
  process.env.GITHUB_APP_PRIVATE_KEY = privateKey
    .export({ type: 'pkcs1', format: 'pem' })
    .toString();
  global.fetch = fetchStub as typeof fetch;
  publisher = await import('../review-publisher');
});

beforeEach(() => {
  db.publications = [];
  db.policies = [];
  db.orgConnections = new Map([
    [
      ORG_ID,
      {
        installationId: ORG_INSTALLATION,
        status: 'ACTIVE',
        accountLogin: 'acme',
      },
    ],
  ]);
  db.userConnections = new Map([[USER, personalConnection()]]);
  db.memberships = new Map([
    [`${USER}:${ORG}`, { orgId: ORG_ID, role: 'MEMBER', isPersonal: false }],
    [`${USER}:${PERSONAL_ORG}`, { orgId: 11, role: 'OWNER', isPersonal: true }],
  ]);
  stub = {
    repositories: [ORG_REPO, PERSONAL_REPO, PERSONAL_ORG_REPO],
    pr: { state: 'open', merged: false, headSha: HEAD },
    tokenStatus: 201,
    reviewResponses: [],
    dismissalStatus: 200,
    permissions: new Map([
      ['alice', { id: Number(USER_ACCOUNT), permission: 'write' }],
    ]),
    threads: new Map(),
    calls: [],
  };
  logCalls.length = 0;
});

afterEach(() => {
  // Nothing secret reaches a log call or a stored row.
  const persisted = JSON.stringify([logCalls, db.publications]);
  expect(persisted).not.toContain(TOKEN);
  expect(persisted).not.toContain('porcupine-lantern');
  expect(persisted).not.toContain('stub-error-body');
});

function reviewPosts() {
  return stub.calls.filter(
    (call) =>
      call.method === 'POST' && /\/pulls\/\d+\/reviews$/.test(call.path),
  );
}

function lastReviewEvent(): unknown {
  return (reviewPosts().at(-1)?.body as { event?: string } | undefined)?.event;
}

async function publish(
  overrides: Partial<import('../review-publisher').PublishReviewInput> = {},
): Promise<ReviewPublishResult> {
  return publisher.publishReview(input(overrides), deps);
}

function approvalReason(result: ReviewPublishResult): string {
  if (result.status !== 'published')
    throw new Error(`not published: ${JSON.stringify(result)}`);
  return result.approval.reason;
}

// --- Owner resolution and unavailable reasons -------------------------------

describe('owner resolution', () => {
  it('posts as the org installation for a member', async () => {
    const result = await publish();
    expect(result).toMatchObject({
      status: 'published',
      approval: { reason: 'policy_off' },
    });
    expect(reviewPosts()[0]?.path).toBe('/repos/acme/widgets/pulls/1/reviews');
  });

  it.each([
    ['a non-member', { actor: { userId: OTHER_USER } }, 'no_org_connection'],
    [
      'a Personal organization',
      { runOwner: `org:${PERSONAL_ORG}` },
      'no_org_connection',
    ],
    ['an unknown owner value', { runOwner: 'team:x' }, 'no_org_connection'],
  ])(
    'answers %s as unavailable with no row',
    async (_label, overrides, reason) => {
      expect(await publish(overrides)).toEqual({
        status: 'unavailable',
        reason,
      });
      expect(db.publications).toHaveLength(0);
      expect(reviewPosts()).toHaveLength(0);
    },
  );

  it('answers an org without an ACTIVE connection as no_org_connection', async () => {
    db.orgConnections.set(ORG_ID, {
      installationId: ORG_INSTALLATION,
      status: 'SUSPENDED',
      accountLogin: 'acme',
    });
    expect(await publish()).toEqual({
      status: 'unavailable',
      reason: 'no_org_connection',
    });
    expect(db.publications).toHaveLength(0);
  });

  it('answers the flag off as flag_off', async () => {
    const result = await publisher.publishReview(input(), {
      ...deps,
      flagEnabled: async () => false,
    });
    expect(result).toEqual({ status: 'unavailable', reason: 'flag_off' });
    expect(stub.calls).toHaveLength(0);
  });

  it('answers a person without a connection as no_personal_connection', async () => {
    db.userConnections.delete(USER);
    expect(
      await publish({
        runOwner: 'personal',
        pr: { owner: 'alice', repo: 'dotfiles', number: 1 },
      }),
    ).toEqual({ status: 'unavailable', reason: 'no_personal_connection' });
  });

  it('answers a repository with no usable personal target as repo_not_installed', async () => {
    expect(
      await publish({
        runOwner: 'personal',
        pr: { owner: 'stranger', repo: 'x', number: 1 },
      }),
    ).toEqual({ status: 'unavailable', reason: 'repo_not_installed' });
    // A target from an older verification generation is not usable.
    db.userConnections.set(USER, personalConnection({ verifiedGeneration: 4 }));
    expect(
      await publish({
        runOwner: 'personal',
        pr: { owner: 'alice', repo: 'dotfiles', number: 1 },
      }),
    ).toEqual({ status: 'unavailable', reason: 'repo_not_installed' });
  });

  it('refuses a personal target whose login matches but account id does not', async () => {
    stub.repositories = [{ ...PERSONAL_REPO, ownerId: 4242 }];
    expect(
      await publish({
        runOwner: 'personal',
        pr: { owner: 'alice', repo: 'dotfiles', number: 1 },
      }),
    ).toEqual({ status: 'unavailable', reason: 'repo_not_installed' });
    expect(db.publications).toHaveLength(0);
  });

  it('answers a repository outside the installation and a missing PR as repo_not_installed', async () => {
    expect(
      await publish({ pr: { owner: 'acme', repo: 'nope', number: 1 } }),
    ).toEqual({
      status: 'unavailable',
      reason: 'repo_not_installed',
    });
  });

  it('answers a refused write token as app_permissions_missing', async () => {
    // A fresh installation, so no token is cached from an earlier test.
    db.orgConnections.set(ORG_ID, {
      installationId: 777,
      status: 'ACTIVE',
      accountLogin: 'acme',
    });
    stub.repositories = [{ ...ORG_REPO, installationId: 777 }];
    stub.tokenStatus = 403;
    expect(await publish()).toEqual({
      status: 'unavailable',
      reason: 'app_permissions_missing',
    });
    expect(db.publications).toHaveLength(0);
  });

  it('posts a personal GitHub-org repository but never approves it', async () => {
    enablePolicy({ userId: USER });
    const result = await publish({
      runOwner: 'personal',
      pr: { owner: 'alice-org', repo: 'site', number: 1 },
    });
    expect(approvalReason(result)).toBe('personal_repo_not_owned');
    expect(lastReviewEvent()).toBe('COMMENT');
  });
});

// --- The decision table -----------------------------------------------------

describe('approval decision', () => {
  beforeEach(() => enablePolicy({ organizationId: ORG_ID }));

  it('approves a passing review of the current head, with the footer before the marker', async () => {
    const body = `${REVIEW_TEXT}\n\n<!-- AI_REVIEW_DATA: {"a":1} -->`;
    const result = await publish({
      payload: { body, comments: [], replies: [] },
    });
    expect(result).toMatchObject({
      status: 'published',
      approval: { state: 'approved', reason: 'approved', minScore: 8 },
    });
    const posted = reviewPosts()[0]?.body as {
      event: string;
      body: string;
      commit_id: string;
    };
    expect(posted.event).toBe('APPROVE');
    expect(posted.commit_id).toBe(HEAD);
    expect(posted.body).toMatch(
      /Approved under the organization's code review policy \(minimum score 8\)\.\n<!-- AI_REVIEW_DATA: \{"a":1\} -->$/,
    );
  });

  it('approves a draft PR', async () => {
    // GitHub reports a draft as open; drafts can be approved.
    expect(approvalReason(await publish())).toBe('approved');
  });

  it.each<
    [
      string,
      () => void,
      Partial<import('../review-publisher').PublishReviewInput>,
      string,
    ]
  >([
    [
      'the policy is off',
      () => {
        db.policies[0]!.enabled = false;
      },
      {},
      'policy_off',
    ],
    [
      'the policy is bound to another installation',
      () => {
        db.policies[0]!.boundGitHubAccount = '999';
      },
      {},
      'policy_off',
    ],
    [
      'the repository is not selected',
      () => {
        db.policies[0]!.repoScope = 'SELECTED';
        db.policies[0]!.repositories = [{ id: '4', fullName: 'acme/other' }];
      },
      {},
      'repo_not_selected',
    ],
    [
      'the PR is closed',
      () => {
        stub.pr.state = 'closed';
      },
      {},
      'pr_not_open',
    ],
    [
      'the PR is merged',
      () => {
        stub.pr.state = 'closed';
        stub.pr.merged = true;
      },
      {},
      'pr_not_open',
    ],
    [
      'the verdict is not pass',
      () => undefined,
      { approvalFacts: { verdict: 'fail', score: 9, complete: true } },
      'not_pass',
    ],
    [
      'the score is below the minimum',
      () => undefined,
      { approvalFacts: { verdict: 'pass', score: 7, complete: true } },
      'below_min_score',
    ],
    [
      'the score is not an integer',
      () => undefined,
      { approvalFacts: { verdict: 'pass', score: 8.5, complete: true } },
      'below_min_score',
    ],
    [
      'the score is missing',
      () => undefined,
      { approvalFacts: { verdict: 'pass', score: null, complete: true } },
      'below_min_score',
    ],
    [
      'the review is incomplete',
      () => undefined,
      { approvalFacts: { verdict: 'pass', score: 9, complete: false } },
      'incomplete',
    ],
    [
      'the review included uncommitted changes',
      () => undefined,
      { reviewedUncommitted: true },
      'uncommitted',
    ],
    [
      'new commits landed since the review',
      () => {
        stub.pr.headSha = OTHER_HEAD;
      },
      {},
      'head_moved',
    ],
    [
      'the reviewed head is not a full SHA',
      () => undefined,
      { reviewedHead: '' },
      'head_moved',
    ],
  ])('does not approve when %s', async (_label, arrange, overrides, reason) => {
    arrange();
    expect(approvalReason(await publish(overrides))).toBe(reason);
    expect(lastReviewEvent()).toBe('COMMENT');
  });

  it.each<[string, () => void]>([
    [
      'the requester has no linked GitHub account',
      () => {
        db.userConnections.delete(USER);
      },
    ],
    [
      'the requester disconnected their GitHub account',
      () => {
        db.userConnections.set(
          USER,
          personalConnection({ status: 'DISCONNECTED' }),
        );
      },
    ],
    [
      "the requester's linked GitHub account needs sign-in again",
      () => {
        db.userConnections.set(
          USER,
          personalConnection({ status: 'NEEDS_REAUTH' }),
        );
      },
    ],
    [
      "the requester's linked GitHub account has no login",
      () => {
        db.userConnections.set(USER, personalConnection({ githubLogin: null }));
      },
    ],
  ])(
    'does not approve when %s (requester_not_connected)',
    async (_label, arrange) => {
      arrange();
      expect(approvalReason(await publish())).toBe('requester_not_connected');
      expect(lastReviewEvent()).toBe('COMMENT');
      expect(dismissals()).toHaveLength(0);
    },
  );

  it.each<[string, () => void]>([
    [
      'the requester has the triage role (GitHub reports read)',
      () => {
        stub.permissions.set('alice', {
          id: Number(USER_ACCOUNT),
          permission: 'read',
          roleName: 'triage',
        });
      },
    ],
    [
      'the requester can only read the repository',
      () => {
        stub.permissions.set('alice', {
          id: Number(USER_ACCOUNT),
          permission: 'read',
        });
      },
    ],
    [
      "the requester's login now belongs to another GitHub account",
      () => {
        stub.permissions.set('alice', { id: 4242, permission: 'admin' });
      },
    ],
    [
      'the permission lookup fails',
      () => {
        stub.permissions.set('alice', 502);
      },
    ],
  ])(
    'does not approve when %s (requester_not_writer)',
    async (_label, arrange) => {
      arrange();
      expect(approvalReason(await publish())).toBe('requester_not_writer');
      expect(lastReviewEvent()).toBe('COMMENT');
    },
  );

  it('approves for a requester with the maintain role (GitHub reports write)', async () => {
    stub.permissions.set('alice', {
      id: Number(USER_ACCOUNT),
      permission: 'write',
      roleName: 'maintain',
    });
    expect(approvalReason(await publish())).toBe('approved');
  });

  it('approves for a requester with admin access', async () => {
    stub.permissions.set('alice', {
      id: Number(USER_ACCOUNT),
      permission: 'admin',
    });
    expect(approvalReason(await publish())).toBe('approved');
  });

  it("approves a personal run of the person's own repository without a write-access lookup", async () => {
    db.policies = [];
    enablePolicy({ userId: USER });
    stub.permissions.clear();
    const result = await publish({
      runOwner: 'personal',
      pr: { owner: 'alice', repo: 'dotfiles', number: 1 },
    });
    expect(approvalReason(result)).toBe('approved');
    expect(
      stub.calls.some((call) => call.path.includes('/collaborators/')),
    ).toBe(false);
  });

  it('skips the write-access lookup for a review that cannot approve', async () => {
    await publish({
      approvalFacts: { verdict: 'fail', score: 9, complete: true },
    });
    expect(
      stub.calls.some((call) => call.path.includes('/collaborators/')),
    ).toBe(false);
  });

  it('approves a selected repository by its immutable id', async () => {
    db.policies[0]!.repoScope = 'SELECTED';
    db.policies[0]!.repositories = [
      { id: String(ORG_REPO.id), fullName: 'renamed/old' },
    ];
    expect(approvalReason(await publish())).toBe('approved');
  });

  it('omits commit_id for a review that included uncommitted changes', async () => {
    await publish({ reviewedUncommitted: true });
    expect(reviewPosts()[0]?.body).not.toHaveProperty('commit_id');
  });
});

// --- Review POST fallbacks ---------------------------------------------------

const LINE_COMMENT = {
  path: 'src/a.ts',
  body: 'inline note',
  line: 3,
  side: 'RIGHT' as const,
};

describe('review POST fallbacks', () => {
  it('retries an APPROVE with comments omitted, then downgrades to COMMENT', async () => {
    enablePolicy({ organizationId: ORG_ID });
    stub.reviewResponses = [{ status: 422 }, { status: 422 }];
    const result = await publish({
      payload: { body: REVIEW_TEXT, comments: [LINE_COMMENT], replies: [] },
    });
    const posts = reviewPosts().map(
      (call) => call.body as Record<string, unknown>,
    );
    expect(posts.map((post) => post.event)).toEqual([
      'APPROVE',
      'APPROVE',
      'COMMENT',
    ]);
    expect(posts[1]?.comments).toEqual([]);
    expect(String(posts[1]?.body)).toContain('Inline comments omitted');
    expect(String(posts[2]?.body)).not.toContain('Approved under');
    for (const post of posts.filter(
      (candidate) => candidate.event === 'APPROVE',
    )) {
      expect(post.commit_id).toBe(HEAD);
    }
    expect(result).toMatchObject({
      status: 'published',
      approval: { state: 'not_approved', reason: 'github_refused' },
      counts: { inline: 0, omitted: 1 },
    });
  });

  it('retries a COMMENT with comments omitted, then without commit_id', async () => {
    stub.reviewResponses = [{ status: 422 }, { status: 422 }];
    const result = await publish({
      payload: { body: REVIEW_TEXT, comments: [LINE_COMMENT], replies: [] },
    });
    const posts = reviewPosts().map(
      (call) => call.body as Record<string, unknown>,
    );
    expect(posts).toHaveLength(3);
    expect(posts[0]?.commit_id).toBe(HEAD);
    expect(posts[1]?.comments).toEqual([]);
    expect(posts[1]?.commit_id).toBe(HEAD);
    expect(posts[2]).not.toHaveProperty('commit_id');
    expect(result.status).toBe('published');
  });

  it('fails as github_error after every COMMENT rung is refused', async () => {
    stub.reviewResponses = [{ status: 422 }, { status: 422 }, { status: 422 }];
    const result = await publish({
      payload: { body: REVIEW_TEXT, comments: [LINE_COMMENT], replies: [] },
    });
    expect(result).toEqual({ status: 'failed', reason: 'github_error' });
    expect(db.publications[0]?.state).toBe('FAILED');
  });

  it('answers a 403 on the POST as unavailable and removes the row', async () => {
    stub.reviewResponses = [{ status: 403 }];
    expect(await publish()).toEqual({
      status: 'unavailable',
      reason: 'app_permissions_missing',
    });
    expect(db.publications).toHaveLength(0);
  });

  it('answers a timeout as outcome_unknown without a second POST', async () => {
    stub.reviewResponses = ['network'];
    expect(await publish()).toEqual({
      status: 'failed',
      reason: 'outcome_unknown',
    });
    expect(reviewPosts()).toHaveLength(1);
    expect(db.publications[0]?.state).toBe('FAILED');
  });

  it('posts file-level comments after the review on the PR head', async () => {
    const result = await publish({
      payload: {
        body: REVIEW_TEXT,
        comments: [
          LINE_COMMENT,
          { path: 'README.md', body: 'file note', subject_type: 'file' },
        ],
        replies: [],
      },
    });
    const file = stub.calls.find((call) =>
      /\/pulls\/1\/comments$/.test(call.path),
    );
    expect(file?.body).toMatchObject({
      subject_type: 'file',
      commit_id: HEAD,
      path: 'README.md',
    });
    expect(result).toMatchObject({ counts: { inline: 1, fileLevel: 1 } });
  });
});

// --- Superseded approvals ----------------------------------------------------

function approvalRow(overrides: Partial<PublicationRow>): void {
  db.publications.push({
    id: db.nextId++,
    requestedByUserId: USER,
    idempotencyKeyHash: `h${db.nextId}`,
    state: 'PUBLISHED',
    organizationId: ORG_ID,
    userId: null,
    installationId: String(ORG_INSTALLATION),
    repoId: String(ORG_REPO.id),
    repoOwner: 'acme',
    repoName: 'widgets',
    prNumber: 1,
    reviewId: '77',
    reviewUrl: 'u',
    event: 'APPROVE',
    reviewedHead: OTHER_HEAD,
    approvalReason: 'approved',
    executionRef: null,
    dismissedAt: null,
    result: null,
    ...overrides,
  });
}

function dismissals() {
  return stub.calls.filter((call) => call.path.endsWith('/dismissals'));
}

describe('superseded approvals', () => {
  it('dismisses an earlier approval, and retries a failed dismissal on the next non-approving review', async () => {
    approvalRow({});
    stub.dismissalStatus = 500;
    expect(await publish()).toMatchObject({
      counts: { dismissedApprovals: 0 },
    });
    expect(db.publications[0]?.dismissedAt).toBeNull();
    stub.dismissalStatus = 200;
    expect(await publish()).toMatchObject({
      counts: { dismissedApprovals: 1 },
    });
    expect(db.publications[0]?.dismissedAt).not.toBeNull();
    expect(dismissals()).toHaveLength(2);
    expect(dismissals()[1]?.body).toMatchObject({
      message: "Superseded by a newer review that didn't pass.",
    });
  });

  it('counts a 404 or 422 dismissal as dismissed', async () => {
    approvalRow({});
    stub.dismissalStatus = 422;
    expect(await publish()).toMatchObject({
      counts: { dismissedApprovals: 1 },
    });
  });

  it('dismisses when the COMMENT post itself failed', async () => {
    approvalRow({});
    stub.reviewResponses = [{ status: 500 }];
    expect(await publish()).toEqual({
      status: 'failed',
      reason: 'outcome_unknown',
    });
    expect(dismissals()).toHaveLength(1);
  });

  it.each<[string, StubResponse[], 'published' | 'failed']>([
    ['is posted', [], 'published'],
    ['fails to post', [{ status: 500 }], 'failed'],
  ])(
    'keeps earlier approvals when a review refused only for write access %s',
    async (_label, responses, status) => {
      enablePolicy({ organizationId: ORG_ID });
      approvalRow({});
      stub.permissions.set('alice', 502);
      stub.reviewResponses = responses;
      const result = await publish();
      expect(result.status).toBe(status);
      if (result.status === 'published') {
        expect(approvalReason(result)).toBe('requester_not_writer');
        expect(result.counts.dismissedApprovals).toBe(0);
      }
      expect(dismissals()).toHaveLength(0);
    },
  );

  it('keeps earlier approvals when a review refused only for a missing GitHub link is posted', async () => {
    enablePolicy({ organizationId: ORG_ID });
    approvalRow({});
    db.userConnections.delete(USER);
    const result = await publish();
    expect(result.status).toBe('published');
    if (result.status === 'published') {
      expect(approvalReason(result)).toBe('requester_not_connected');
      expect(result.counts.dismissedApprovals).toBe(0);
    }
    expect(dismissals()).toHaveLength(0);
  });

  it('keeps earlier approvals when an approving review POST fails', async () => {
    enablePolicy({ organizationId: ORG_ID });
    approvalRow({});
    stub.reviewResponses = [{ status: 500 }];
    expect(await publish()).toEqual({
      status: 'failed',
      reason: 'outcome_unknown',
    });
    expect(dismissals()).toHaveLength(0);
  });

  it("keeps the current head's approval when a late review covered an older commit", async () => {
    approvalRow({ reviewedHead: HEAD });
    await publish({ reviewedHead: OTHER_HEAD });
    expect(dismissals()).toHaveLength(0);
  });

  it('does not dismiss when this review approves', async () => {
    enablePolicy({ organizationId: ORG_ID });
    approvalRow({});
    await publish();
    expect(dismissals()).toHaveLength(0);
  });
});

// --- Replies and thread resolution ------------------------------------------

describe('thread resolution', () => {
  const reply = (threadId: string) => ({
    body: 'Fixed.',
    comment_id: 55,
    thread_id: threadId,
    action: 'resolve',
  });

  it('resolves an App-authored thread on this PR', async () => {
    stub.threads.set('T1', {
      prNumber: 1,
      repo: 'acme/widgets',
      viewerDidAuthor: true,
    });
    const result = await publish({
      payload: { body: REVIEW_TEXT, comments: [], replies: [reply('T1')] },
    });
    expect(result).toMatchObject({ counts: { replies: 1, resolved: 1 } });
  });

  it('falls back to the App bot login when viewerDidAuthor is absent', async () => {
    stub.threads.set('T1', {
      prNumber: 1,
      repo: 'acme/widgets',
      login: `${APP_SLUG}[bot]`,
    });
    const result = await publish({
      payload: { body: REVIEW_TEXT, comments: [], replies: [reply('T1')] },
    });
    expect(result).toMatchObject({ counts: { resolved: 1 } });
  });

  it.each([
    [
      'on another PR',
      { prNumber: 2, repo: 'acme/widgets', viewerDidAuthor: true },
    ],
    [
      'the App did not write',
      { prNumber: 1, repo: 'acme/widgets', viewerDidAuthor: false },
    ],
  ])('refuses to resolve a thread %s', async (_label, thread) => {
    stub.threads.set('T1', thread);
    const result = await publish({
      payload: { body: REVIEW_TEXT, comments: [], replies: [reply('T1')] },
    });
    expect(result).toMatchObject({ counts: { replies: 1, resolved: 0 } });
    expect(
      stub.calls.some((call) =>
        JSON.stringify(call.body ?? '').includes('resolveReviewThread'),
      ),
    ).toBe(false);
  });
});

// --- Idempotent replay ------------------------------------------------------

describe('idempotent replay', () => {
  it('replays a settled key without posting', async () => {
    const request = input();
    const first = await publisher.publishReview(request, deps);
    const second = await publisher.publishReview(request, deps);
    expect(second).toEqual(first);
    expect(reviewPosts()).toHaveLength(1);
  });

  it('waits on a PENDING key that settles', async () => {
    const request = input();
    const hash = publisher.reviewPublishKeyHash(request.idempotencyKey);
    approvalRow({
      requestedByUserId: USER,
      idempotencyKeyHash: hash,
      state: 'PENDING',
      event: null,
      reviewId: null,
    });
    const settled: ReviewPublishResult = {
      status: 'failed',
      reason: 'github_error',
    };
    let slept = 0;
    const result = await publisher.publishReview(request, {
      ...deps,
      sleep: async () => {
        slept += 1;
        if (slept === 2) {
          Object.assign(db.publications[0]!, {
            state: 'FAILED',
            result: settled,
          });
        }
      },
    });
    expect(result).toEqual(settled);
    expect(reviewPosts()).toHaveLength(0);
  });

  it('answers a PENDING key that never settles as outcome_unknown', async () => {
    const request = input();
    approvalRow({
      idempotencyKeyHash: publisher.reviewPublishKeyHash(
        request.idempotencyKey,
      ),
      state: 'PENDING',
    });
    let clock = 0;
    const result = await publisher.publishReview(request, {
      ...deps,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    expect(result).toEqual({ status: 'failed', reason: 'outcome_unknown' });
    expect(reviewPosts()).toHaveLength(0);
  });

  it('does not replay the same key from another user', async () => {
    db.memberships.set(`${OTHER_USER}:${ORG}`, {
      orgId: ORG_ID,
      role: 'MEMBER',
      isPersonal: false,
    });
    const request = input();
    await publisher.publishReview(request, deps);
    await publisher.publishReview(
      { ...request, actor: { userId: OTHER_USER } },
      deps,
    );
    expect(reviewPosts()).toHaveLength(2);
  });

  it('accepts a 3,072-character key, stored only as its hash', async () => {
    const key = 'k'.repeat(3072);
    const result = await publisher.publishReview(
      { ...input(), idempotencyKey: key },
      deps,
    );
    expect(result.status).toBe('published');
    expect(db.publications[0]?.idempotencyKeyHash).toHaveLength(64);
    expect(JSON.stringify(db.publications)).not.toContain(key);
  });
});

// --- The web core handler ---------------------------------------------------

describe('core.pullRequest.review.publish', () => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  let handlers: typeof import('../../web-core/pull-request-reviews');
  beforeAll(async () => {
    handlers = await import('../../web-core/pull-request-reviews');
  });

  const session = (userId: number) =>
    ({
      user: { id: userId, email: 'a@example.com', externalId: 'u' },
    }) as never;

  const params = (extra: Record<string, unknown> = {}) => ({
    owner: `org:${ORG}`,
    pr: { owner: 'acme', repo: 'widgets', number: 1 },
    reviewedHead: HEAD,
    reviewedUncommitted: false,
    payload: { body: REVIEW_TEXT, comments: [], replies: [] },
    approvalFacts: { verdict: 'pass', score: 9, complete: true },
    executionRef: 'exec-1',
    _meta: { idempotencyKey: `handler-${keySeq++}` },
    ...extra,
  });

  it('takes the actor from the session, never from params', async () => {
    const operation =
      handlers.webCorePullRequestReviewOperations(deps)[
        'core.pullRequest.review.publish'
      ]!;
    await expect(
      operation.handle({
        session: session(OTHER_USER),
        params: params({ actor: { userId: USER } }),
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(
      await operation.handle({
        session: session(OTHER_USER),
        params: params(),
      }),
    ).toEqual({
      status: 'unavailable',
      reason: 'no_org_connection',
    });
    expect(
      await operation.handle({ session: session(USER), params: params() }),
    ).toMatchObject({
      status: 'published',
    });
    expect(db.publications[0]?.requestedByUserId).toBe(USER);
  });

  it('refuses a request without an idempotency key', async () => {
    const operation =
      handlers.webCorePullRequestReviewOperations(deps)[
        'core.pullRequest.review.publish'
      ]!;
    const { _meta: _omitted, ...withoutKey } = params();
    await expect(
      operation.handle({ session: session(USER), params: withoutKey }),
    ).rejects.toMatchObject({
      payload: { kind: 'invalid_argument' },
    });
    expect(reviewPosts()).toHaveLength(0);
  });

  it('is available only while the flag is on', async () => {
    const operation =
      handlers.webCorePullRequestReviewOperations(deps)[
        'core.pullRequest.review.publish'
      ]!;
    mockFlagOn = false;
    expect(await operation.available?.(session(USER))).toBe(false);
    mockFlagOn = true;
    expect(await operation.available?.(session(USER))).toBe(true);
  });
});
