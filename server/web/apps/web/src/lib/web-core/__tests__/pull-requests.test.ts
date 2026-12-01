jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/cloud/cloud-worktree-store', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-worktree-store'),
  readOwnedWorktreeRow: jest.fn(),
}));

import {
  type CanopyErrorPayload,
  CorePullRequestAlignBaseResultSchema,
  CorePullRequestRefreshResultSchema,
  CorePullRequestSchema,
  type CorePullRequestListParams,
} from '@canopy/protocol/canopy-core';
import {
  CLOUD_PULL_REQUEST_MERGE_METHOD_CHANGED,
  CLOUD_PULL_REQUEST_DEADLINE_PASSED,
  CLOUD_PULL_REQUEST_HEAD_MISSING,
  CLOUD_PULL_REQUEST_REPOSITORY_REPLACED,
  CloudPullRequestError,
} from '@/lib/cloud/cloud-pull-request-errors';
import {
  readOwnedWorktreeFromDatabase,
  resolveCloudPullRequestWorktreeTarget,
  type CloudPullRequestOwnedWorktree,
  type CloudPullRequestRepositoryRow,
  type CloudPullRequestTarget,
  type CloudPullRequestWorktreeTargetDeps,
} from '@/lib/cloud/cloud-pull-request-target';
import {
  createCloudPullRequest,
  readCloudPullRequestBranch,
  toCloudPullRequestGitHubError,
  type CloudPullRequestDeps,
  type CloudPullRequestView,
} from '@/lib/cloud/cloud-pull-requests';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  adoptCloudWorktreeBase,
  mergeCloudPullRequest,
  type CloudPullRequestMergeDeps,
} from '@/lib/cloud/cloud-pull-request-merge';
import { readOwnedWorktreeRow } from '@/lib/cloud/cloud-worktree-store';
import { readReviewSummary } from '@/lib/github/user-pull-requests';
import { GitHubApiError } from '@/lib/github/app-client';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { WebCoreError } from '@/lib/web-core/operations';
import { GitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import type { GitHubUserClient } from '@/lib/github/user-client';
import type { RemoteControlPullRequestRepoStatus } from '@canopy/protocol/remote-control/shell';
import {
  WEB_CORE_PULL_REQUEST_OPERATIONS,
  alignWebCorePullRequestBase,
  createWebCorePullRequest,
  getWebCorePullRequest,
  listWebCorePullRequests,
  mergeWebCorePullRequest,
  refreshWebCorePullRequests,
  type WebCorePullRequestDeps,
} from '@/lib/web-core/pull-requests';

/** A handler's answer or its typed refusal, so tests assert on either. */
async function outcome<Result>(
  answer: Promise<Result>,
): Promise<
  | { readonly ok: true; readonly result: Result }
  | { readonly ok: false; readonly error: CanopyErrorPayload }
> {
  try {
    return { ok: true, result: await answer };
  } catch (error) {
    if (!(error instanceof WebCoreError)) throw error;
    return { ok: false, error: error.payload };
  }
}

/** A signed-in user's session on the canopy brand. */
function webCoreTestSession(userId: number): WebCoreSession {
  return {
    auth: { kind: 'browser', sessionId: 1 },
    brandId: 'canopy',
    principalId: `user:u-${userId}`,
    user: {
      id: userId,
      externalId: `u-${userId}`,
      name: 'Test user',
      email: 'user@example.com',
      emailVerified: true,
      image: null,
      role: 'user',
      status: 'active',
      twoFactorEnabled: false,
      isAnonymous: false,
      inviteLimit: 0,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      personalOrganizationId: null,
      personalOrganizationExternalId: null,
      organizationExternalIds: [],
      organizationTeamExternalIds: [],
    },
    request: new Request('https://example.com'),
  };
}

const SESSION = webCoreTestSession(7);
const WORKTREE = '22222222-2222-4222-8222-222222222222';
const REPOSITORY = '33333333-3333-4333-8333-333333333333';
const REPOSITORY_ID = `cloudrepo1.${WORKTREE}.${REPOSITORY}`;
const PR_12 = `cloudpr1.${WORKTREE}.${REPOSITORY}.12`;
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const UPDATED = '2026-11-04T10:00:00Z';
const KEY = { _meta: { idempotencyKey: 'key-1' } };

const TARGET: CloudPullRequestTarget = {
  userId: 7,
  coreAccountId: 'account-1',
  coreSessionId: 'git-session-1',
  worktreeExternalId: WORKTREE,
  repository: {
    externalId: REPOSITORY,
    coreRepoId: 'mount-1',
    owner: 'acme',
    name: 'app',
    githubRepositoryId: '1001',
    branchName: 'feature/login',
    baseBranch: 'main',
  },
};

function pullJson(overrides: Record<string, unknown> = {}) {
  return {
    number: 12,
    html_url: 'https://github.com/acme/app/pull/12',
    state: 'open',
    draft: false,
    merged_at: null,
    created_at: '2026-11-04T09:00:00Z',
    updated_at: UPDATED,
    title: 'Add login',
    body: null,
    comments: 2,
    review_comments: 5,
    head: { ref: 'feature/login', sha: HEAD, repo: { id: 1001 } },
    base: { ref: 'main', sha: BASE },
    mergeable: false,
    ...overrides,
  };
}

interface GitHub {
  readonly client: GitHubUserClient;
  readonly gets: string[];
  readonly writes: { method: string; path: string; body: unknown }[];
}

function github(
  options: {
    readonly pull?: Record<string, unknown>;
    readonly listed?: Record<string, unknown>[];
    readonly threads?: number;
    readonly fail?: unknown;
    /** GitHub withholds the head commit's checks from the credential. */
    readonly checksWithheld?: boolean;
  } = {},
): GitHub {
  const gets: string[] = [];
  const writes: GitHub['writes'] = [];
  const reads = (path: string): unknown => {
    if (options.fail !== undefined) throw options.fail;
    if (path.startsWith('/repos/acme/app/pulls?'))
      return options.listed ?? [pullJson()];
    if (/^\/repos\/acme\/app\/pulls\/\d+$/.test(path))
      return pullJson({
        ...options.pull,
        number: Number(path.split('/').pop()),
      });
    if (options.checksWithheld === true && path.includes('/commits/'))
      throw new GitHubApiError('forbidden', 403, false, 'forbidden');
    if (path.startsWith(`/repos/acme/app/commits/${HEAD}/check-runs`))
      return {
        total_count: 2,
        check_runs: [
          {
            name: 'build',
            head_sha: HEAD,
            status: 'completed',
            conclusion: 'startup_failure',
            details_url: 'https://ci/build',
            node_id: 'CR_build',
            completed_at: '2026-11-04T09:30:00Z',
          },
          {
            name: 'lint',
            head_sha: HEAD,
            status: 'waiting',
            conclusion: null,
            node_id: 'CR_lint',
            completed_at: null,
          },
        ],
      };
    if (path.startsWith(`/repos/acme/app/commits/${HEAD}/status`))
      return {
        sha: HEAD,
        state: 'pending',
        total_count: 2,
        statuses: [
          {
            context: 'legacy',
            state: 'error',
            target_url: 'https://ci/legacy',
            node_id: 'SC_legacy',
            created_at: '2026-11-04T09:20:00Z',
          },
          {
            context: 'deploy',
            state: 'pending',
            target_url: null,
            node_id: 'SC_deploy',
            created_at: '2026-11-04T09:21:00Z',
          },
        ],
      };
    throw new Error(`unexpected GitHub read ${path}`);
  };
  return {
    gets,
    writes,
    client: {
      get: async (path, parse) => {
        gets.push(path);
        return parse(reads(path));
      },
      send: async (method, path, body, parse) => {
        if (path === '/graphql') {
          const total = options.threads ?? 2;
          return parse({
            data: {
              repository: {
                pullRequest: {
                  reviewDecision: 'APPROVED',
                  reviewThreads: {
                    totalCount: total,
                    nodes:
                      total > 100
                        ? []
                        : [{ isResolved: false }, { isResolved: true }],
                  },
                },
              },
            },
          });
        }
        writes.push({ method, path, body });
        return parse(pullJson());
      },
    },
  };
}

function deps(
  gh: GitHub,
  overrides: Partial<WebCorePullRequestDeps> = {},
): WebCorePullRequestDeps & {
  readonly create: jest.Mock;
  readonly merge: jest.Mock;
  readonly mergeMethod: jest.Mock;
  readonly openGitHub: jest.Mock;
  readonly resolveTarget: jest.Mock;
  readonly withIdempotency: jest.Mock;
} {
  return {
    resolveTarget: jest.fn().mockResolvedValue(TARGET),
    headBranch: jest.fn().mockResolvedValue('feature/login'),
    openGitHub: jest.fn().mockResolvedValue(gh.client),
    create: jest.fn().mockResolvedValue({ status: { number: 12 } }),
    merge: jest.fn().mockResolvedValue(null),
    mergeMethod: jest.fn().mockResolvedValue('merge'),
    refresh: jest.fn(),
    refreshRepository: jest.fn(),
    gitHubError: async (error) => toCloudPullRequestGitHubError(error),
    withIdempotency: jest.fn(
      async (_session, _operation, _key, _params, run: () => unknown) => run(),
    ),
    ...overrides,
  } as WebCorePullRequestDeps & {
    readonly create: jest.Mock;
    readonly merge: jest.Mock;
    readonly mergeMethod: jest.Mock;
    readonly openGitHub: jest.Mock;
    readonly resolveTarget: jest.Mock;
    readonly withIdempotency: jest.Mock;
  };
}

const CREATE = {
  integrationId: 'github',
  repositoryId: REPOSITORY_ID,
  title: 'Add login',
  body: 'Why',
  baseBranch: 'main',
  headBranch: 'feature/login',
  expectedHeadSha: HEAD.toUpperCase(),
  draft: false,
  ...KEY,
};

describe('core.pullRequest.get', () => {
  it("projects the worktree's pull request with its checks, reviews and counts", async () => {
    const gh = github();
    const d = deps(gh);

    const pull = await getWebCorePullRequest(
      SESSION,
      { pullRequestId: PR_12, refresh: false },
      d,
    );

    expect(CorePullRequestSchema.parse(pull)).toEqual({
      pullRequestId: PR_12,
      integrationId: 'github',
      repositoryId: REPOSITORY_ID,
      number: 12,
      title: 'Add login',
      body: '',
      url: 'https://github.com/acme/app/pull/12',
      state: 'open',
      draft: false,
      baseBranch: 'main',
      baseSha: BASE,
      headBranch: 'feature/login',
      headSha: HEAD,
      mergeable: 'conflicting',
      reviewDecision: 'approved',
      checks: [
        {
          checkId: 'CR_build',
          name: 'build',
          status: 'completed',
          conclusion: 'failure',
          url: 'https://ci/build',
          completedAt: '2026-11-04T09:30:00Z',
        },
        {
          checkId: 'CR_lint',
          name: 'lint',
          status: 'queued',
          conclusion: null,
          url: null,
          completedAt: null,
        },
        {
          checkId: 'SC_legacy',
          name: 'legacy',
          status: 'completed',
          conclusion: 'failure',
          url: 'https://ci/legacy',
          completedAt: '2026-11-04T09:20:00Z',
        },
        {
          checkId: 'SC_deploy',
          name: 'deploy',
          status: 'queued',
          conclusion: null,
          url: null,
          completedAt: null,
        },
      ],
      reviewThreadCount: 2,
      unresolvedReviewThreadCount: 1,
      commentCount: 2,
      updatedAt: UPDATED,
      revision: Date.parse(UPDATED),
    });
    expect(d.resolveTarget).toHaveBeenCalledWith(7, WORKTREE, REPOSITORY);
  });

  it('answers a merged pull request as merged', async () => {
    const pull = await getWebCorePullRequest(
      SESSION,
      { pullRequestId: PR_12, refresh: true },
      deps(github({ pull: { state: 'closed', merged_at: UPDATED } })),
    );
    expect(pull.state).toBe('merged');
  });

  it('refuses an identifier it did not mint before any read', async () => {
    const d = deps(github());
    for (const pullRequestId of [
      'ghpr1.eyJ9',
      `cloudpr1.${WORKTREE}.${REPOSITORY}.0`,
      `cloudpr1.${WORKTREE}.${REPOSITORY}`,
    ])
      expect(
        await outcome(
          getWebCorePullRequest(SESSION, { pullRequestId, refresh: false }, d),
        ),
      ).toMatchObject({
        ok: false,
        error: { kind: 'invalid_argument', code: 'core.pullRequest.invalidId' },
      });
    expect(d.resolveTarget).not.toHaveBeenCalled();
  });

  it("refuses another user's worktree as an unavailable repository, before GitHub", async () => {
    const d = deps(github(), {
      resolveTarget: jest
        .fn()
        .mockRejectedValue(new CloudPullRequestError('not-found')),
    });
    expect(
      await outcome(
        getWebCorePullRequest(
          SESSION,
          { pullRequestId: PR_12, refresh: false },
          d,
        ),
      ),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.pullRequest.repositoryUnavailable',
      },
    });
    expect(d.openGitHub).not.toHaveBeenCalled();
  });

  it("answers notFound for a pull request that is not the worktree's", async () => {
    for (const pull of [
      { head: { ref: 'other', sha: HEAD, repo: { id: 1001 } } },
      { head: { ref: 'feature/login', sha: HEAD, repo: { id: 9 } } },
    ])
      expect(
        await outcome(
          getWebCorePullRequest(
            SESSION,
            { pullRequestId: PR_12, refresh: false },
            deps(github({ pull })),
          ),
        ),
      ).toMatchObject({
        ok: false,
        error: { kind: 'not_found', code: 'core.pullRequest.notFound' },
      });
  });

  it('maps GitHub failures to the catalog codes', async () => {
    const answer = (fail: unknown) =>
      outcome(
        getWebCorePullRequest(
          SESSION,
          { pullRequestId: PR_12, refresh: false },
          deps(github({ fail })),
        ),
      );
    expect(
      await answer(new GitHubCloudConnectionError('github-cloud-needs-reauth')),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.pullRequest.notAuthenticated',
      },
    });
    expect(
      await answer(new CloudPullRequestError('github-rate-limited')),
    ).toMatchObject({
      ok: false,
      error: { kind: 'resource_exhausted', retry: { kind: 'same_request' } },
    });
  });

  it('fails rather than answer partial review thread counts', async () => {
    expect(
      await outcome(
        getWebCorePullRequest(
          SESSION,
          { pullRequestId: PR_12, refresh: false },
          deps(github({ threads: 101 })),
        ),
      ),
    ).toMatchObject({ ok: false, error: { kind: 'internal' } });
  });
});

describe('core.pullRequest.list', () => {
  const LIST: CorePullRequestListParams = {
    integrationId: null,
    repositoryId: REPOSITORY_ID,
    states: ['open', 'merged'],
    cursor: null,
    limit: 10,
  };

  it.each(['fix login', ''])(
    'refuses a set title query before any read (%s)',
    async (query) => {
      const d = deps(github());
      expect(
        await outcome(listWebCorePullRequests(SESSION, { ...LIST, query }, d)),
      ).toMatchObject({
        ok: false,
        error: { kind: 'capability_unavailable' },
      });
      expect(d.resolveTarget).not.toHaveBeenCalled();
    },
  );

  it("lists the worktree branch's pull requests in the selected states, newest update first", async () => {
    const gh = github({
      listed: [
        pullJson({ number: 3, updated_at: '2026-11-01T00:00:00Z' }),
        pullJson({ number: 4, state: 'closed', merged_at: UPDATED }),
        pullJson({ number: 5, state: 'closed' }),
        pullJson({
          number: 6,
          head: { ref: 'feature/login', sha: HEAD, repo: { id: 9 } },
        }),
      ],
    });

    const page = await listWebCorePullRequests(SESSION, LIST, deps(gh));

    expect(page.nextCursor).toBeNull();
    expect(page.pullRequests.map(({ number }) => number)).toEqual([4, 3]);
    // Open and closed ones are read apart, so neither crowds out the other.
    expect(gh.gets.slice(0, 2)).toEqual([
      '/repos/acme/app/pulls?head=acme%3Afeature%2Flogin&state=open&sort=created&direction=desc&per_page=100',
      '/repos/acme/app/pulls?head=acme%3Afeature%2Flogin&state=closed&sort=created&direction=desc&per_page=10',
    ]);
  });

  it('keeps newest-update-first order across projection batches', async () => {
    const page = await listWebCorePullRequests(
      SESSION,
      { ...LIST, states: ['open'] },
      deps(
        github({
          listed: [1, 2, 3, 4, 5, 6].map((number) =>
            pullJson({ number, updated_at: `2026-10-0${number}T00:00:00Z` }),
          ),
        }),
      ),
    );
    expect(page.pullRequests.map(({ number }) => number)).toEqual([
      6, 5, 4, 3, 2, 1,
    ]);
  });

  it('pages a branch with a cursor bound to its repository and states', async () => {
    const d = deps(
      github({
        listed: [1, 2, 3].map((number) =>
          pullJson({
            number,
            updated_at: `2026-10-0${Math.min(number, 2)}T00:00:00Z`,
          }),
        ),
      }),
    );
    const params = { ...LIST, states: ['open' as const], limit: 2 };
    const first = await listWebCorePullRequests(SESSION, params, d);
    expect(first.pullRequests.map(({ number }) => number)).toEqual([3, 2]);
    expect(first.nextCursor).not.toBeNull();
    const last = await listWebCorePullRequests(
      SESSION,
      { ...params, cursor: first.nextCursor },
      d,
    );
    expect(last.pullRequests.map(({ number }) => number)).toEqual([1]);
    expect(last.nextCursor).toBeNull();
    expect(
      await outcome(
        listWebCorePullRequests(
          SESSION,
          { ...params, states: ['closed'], cursor: first.nextCursor },
          d,
        ),
      ),
    ).toMatchObject({
      error: { code: 'core.pullRequest.list.invalidFilter' },
    });
  });

  it('reads only open pull requests when only open is selected', async () => {
    const gh = github();
    const page = await listWebCorePullRequests(
      SESSION,
      { ...LIST, states: ['open'], limit: 1 },
      deps(gh),
    );
    expect(page.pullRequests).toHaveLength(1);
    expect(gh.gets[0]).toContain('state=open');
  });

  it('refuses what it cannot list before any read', async () => {
    const d = deps(github());
    const code = async (params: Partial<CorePullRequestListParams>) =>
      outcome(listWebCorePullRequests(SESSION, { ...LIST, ...params }, d));
    expect(await code({ repositoryId: null })).toMatchObject({
      error: {
        kind: 'capability_unavailable',
        code: 'core.pullRequest.list.scopeUnsupported',
      },
    });
    expect(await code({ states: [] })).toMatchObject({
      error: { code: 'core.pullRequest.list.invalidFilter' },
    });
    expect(await code({ cursor: 'c1' })).toMatchObject({
      error: { code: 'core.pullRequest.list.invalidFilter' },
    });
    expect(await code({ integrationId: 'gitlab' })).toMatchObject({
      error: { code: 'core.pullRequest.integrationUnavailable' },
    });
    expect(d.resolveTarget).not.toHaveBeenCalled();
  });
});

describe('core.pullRequest.create', () => {
  it("opens the pull request through the panel's create, keyed, with the caller's content", async () => {
    const d = deps(github());

    const pull = await createWebCorePullRequest(SESSION, CREATE, d);

    expect(pull.pullRequestId).toBe(PR_12);
    expect(d.create).toHaveBeenCalledWith(TARGET, {
      expectedBaseBranch: 'main',
      expectedHeadBranch: 'feature/login',
      expectedHeadSha: HEAD,
      content: { title: 'Add login', body: 'Why' },
    });
    expect(d.withIdempotency).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ name: 'core.pullRequest.create' }),
      'key-1',
      // Digested as used: the SHA's case does not split one call in two.
      { ...CREATE, expectedHeadSha: HEAD },
      expect.any(Function),
    );
  });

  it("opens without a title and body as the panel's create_auto does, generating both", async () => {
    const d = deps(github());
    const untitled = {
      integrationId: 'github',
      repositoryId: REPOSITORY_ID,
      baseBranch: 'main',
      headBranch: 'feature/login',
      expectedHeadSha: HEAD,
      draft: false,
      ...KEY,
    };
    await createWebCorePullRequest(SESSION, untitled, d);
    // No content: the panel's create generates the title and body.
    expect(d.create).toHaveBeenCalledWith(TARGET, {
      expectedBaseBranch: 'main',
      expectedHeadBranch: 'feature/login',
      expectedHeadSha: HEAD,
    });
    // A title alone posts an empty body; a body alone is not generated around.
    const titled = deps(github());
    await createWebCorePullRequest(
      SESSION,
      { ...untitled, title: 'Add login' },
      titled,
    );
    expect(titled.create).toHaveBeenCalledWith(
      TARGET,
      expect.objectContaining({ content: { title: 'Add login', body: '' } }),
    );
    const bodyOnly = deps(github());
    expect(
      await outcome(
        createWebCorePullRequest(
          SESSION,
          { ...untitled, body: 'Why' },
          bodyOnly,
        ),
      ),
    ).toMatchObject({ error: { kind: 'capability_unavailable' } });
    expect(bodyOnly.resolveTarget).not.toHaveBeenCalled();
  });

  it("refuses a base other than the worktree's before creating", async () => {
    const d = deps(github());
    expect(
      await outcome(
        createWebCorePullRequest(
          SESSION,
          { ...CREATE, baseBranch: 'release' },
          d,
        ),
      ),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.pullRequest.create.baseRejected',
      },
    });
    expect(d.create).not.toHaveBeenCalled();
  });

  it('refuses blank branches and a short head commit before any read', async () => {
    const d = deps(github());
    expect(
      await outcome(
        createWebCorePullRequest(SESSION, { ...CREATE, headBranch: ' ' }, d),
      ),
    ).toMatchObject({
      error: { code: 'core.pullRequest.create.invalidBranch' },
    });
    expect(
      await outcome(
        createWebCorePullRequest(
          SESSION,
          { ...CREATE, expectedHeadSha: 'abcdef1' },
          d,
        ),
      ),
    ).toMatchObject({ error: { kind: 'capability_unavailable' } });
    expect(d.resolveTarget).not.toHaveBeenCalled();
  });

  it('maps a moved head and a transient GitHub failure for a keyed retry', async () => {
    const answer = (error: CloudPullRequestError) =>
      outcome(
        createWebCorePullRequest(
          SESSION,
          CREATE,
          deps(github(), { create: jest.fn().mockRejectedValue(error) }),
        ),
      );
    expect(
      await answer(new CloudPullRequestError('stale-state')),
    ).toMatchObject({
      error: {
        kind: 'conflict',
        code: 'core.pullRequest.create.headMismatch',
      },
    });
    // The recorded name now resolves to another repository: no refresh of
    // the branch clears it.
    expect(
      await answer(
        new CloudPullRequestError('stale-state', {
          cause: CLOUD_PULL_REQUEST_REPOSITORY_REPLACED,
        }),
      ),
    ).toMatchObject({
      error: {
        kind: 'failed_precondition',
        code: 'core.pullRequest.repositoryUnavailable',
      },
    });
    expect(
      await answer(new CloudPullRequestError('github-unavailable')),
    ).toMatchObject({
      error: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    expect(
      await answer(new CloudPullRequestError('github-forbidden')),
    ).toMatchObject({
      error: {
        kind: 'failed_precondition',
        code: 'core.pullRequest.repositoryUnavailable',
      },
    });
  });

  it('answers projectionUnavailable when the created pull request cannot be read', async () => {
    expect(
      await outcome(
        createWebCorePullRequest(
          SESSION,
          CREATE,
          deps(github({ fail: new Error('down') })),
        ),
      ),
    ).toMatchObject({
      error: {
        kind: 'unavailable',
        code: 'core.pullRequest.projectionUnavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
  });

  it("answers a head branch that is not the worktree's as invalidBranch", async () => {
    const d = deps(github(), {
      create: jest
        .fn()
        .mockRejectedValue(new CloudPullRequestError('stale-state')),
    });
    expect(
      await outcome(
        createWebCorePullRequest(
          SESSION,
          { ...CREATE, headBranch: 'someone-else' },
          d,
        ),
      ),
    ).toMatchObject({
      error: {
        kind: 'invalid_argument',
        code: 'core.pullRequest.create.invalidBranch',
      },
    });
  });

  it('answers projectionUnavailable when create names a pull request that is not open', async () => {
    expect(
      await outcome(
        createWebCorePullRequest(
          SESSION,
          CREATE,
          deps(github({ pull: { state: 'closed' } })),
        ),
      ),
    ).toMatchObject({
      error: { code: 'core.pullRequest.projectionUnavailable' },
    });
  });

  it("answers projectionUnavailable when the refresh names another branch's pull request", async () => {
    // The worktree switched branches between the post and the refresh.
    const d = deps(
      github({
        pull: { head: { ref: 'feature/other', sha: HEAD, repo: { id: 1001 } } },
      }),
    );
    expect(
      await outcome(createWebCorePullRequest(SESSION, CREATE, d)),
    ).toMatchObject({
      error: {
        code: 'core.pullRequest.projectionUnavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
  });

  it('returns an adopted open pull request even into another base, as the catalog says', async () => {
    const pull = await createWebCorePullRequest(
      SESSION,
      CREATE,
      deps(github({ pull: { base: { ref: 'release', sha: BASE } } })),
    );
    expect(pull.baseBranch).toBe('release');
  });

  it('opens nothing once the deadline has passed', async () => {
    const d = deps(github());
    expect(
      await outcome(
        createWebCorePullRequest(
          SESSION,
          {
            ...CREATE,
            _meta: {
              idempotencyKey: 'key-1',
              deadlineAt: '2000-01-01T00:00:00Z',
            },
          },
          d,
        ),
      ),
    ).toMatchObject({
      error: {
        kind: 'deadline_exceeded',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(d.create).not.toHaveBeenCalled();
  });

  it('answers a deadline the panel finds passed before its post', async () => {
    const d = deps(github(), {
      create: jest
        .fn()
        .mockRejectedValue(new CloudPullRequestError('cancelled')),
    });
    const deadlineAt = '2999-01-01T00:00:00Z';
    expect(
      await outcome(
        createWebCorePullRequest(
          SESSION,
          { ...CREATE, _meta: { idempotencyKey: 'key-1', deadlineAt } },
          d,
        ),
      ),
    ).toMatchObject({
      error: {
        kind: 'deadline_exceeded',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(d.create).toHaveBeenCalledWith(
      TARGET,
      expect.objectContaining({ deadlineAt: Date.parse(deadlineAt) }),
    );
  });

  it('runs the owner gate before a same-key replay', async () => {
    const d = deps(github(), {
      resolveTarget: jest
        .fn()
        .mockRejectedValue(new CloudPullRequestError('not-found')),
      // A store holding this key's outcome answers without running create.
      withIdempotency: jest.fn().mockResolvedValue({ pullRequestId: PR_12 }),
    });
    expect(
      await outcome(createWebCorePullRequest(SESSION, CREATE, d)),
    ).toMatchObject({
      error: {
        kind: 'failed_precondition',
        code: 'core.pullRequest.repositoryUnavailable',
      },
    });
    expect(d.withIdempotency).not.toHaveBeenCalled();
  });

  it('admits the keyed _meta the wire carries and requires its key', async () => {
    const { handle } =
      WEB_CORE_PULL_REQUEST_OPERATIONS['core.pullRequest.create'];
    expect(
      await outcome(
        handle({ session: SESSION, params: { ...CREATE, _meta: {} } }),
      ),
    ).toMatchObject({ error: { kind: 'invalid_argument' } });
  });
});

describe('what the chat panel does not do', () => {
  it('refuses a draft before any read: the panel never opens one', async () => {
    const d = deps(github());
    expect(
      await outcome(
        createWebCorePullRequest(SESSION, { ...CREATE, draft: true }, d),
      ),
    ).toMatchObject({ error: { kind: 'capability_unavailable' } });
    expect(d.resolveTarget).not.toHaveBeenCalled();
  });

  it('serves no update', () => {
    expect(Object.keys(WEB_CORE_PULL_REQUEST_OPERATIONS).sort()).toEqual([
      'core.pullRequest.alignBase',
      'core.pullRequest.create',
      'core.pullRequest.get',
      'core.pullRequest.list',
      'core.pullRequest.merge',
      'core.pullRequest.refresh',
    ]);
  });
});

describe('core.pullRequest.merge', () => {
  const MERGE = {
    pullRequestId: PR_12,
    expectedRevision: Date.parse(UPDATED),
    expectedHeadSha: HEAD.toUpperCase(),
    strategy: 'merge' as const,
    ...KEY,
  };

  /** GitHub's pull request: open until the panel's merge lands. */
  function mergingGitHub() {
    const pull: Record<string, unknown> = {};
    const gh = github({ pull });
    const merge = jest.fn(async () => {
      Object.assign(pull, {
        state: 'closed',
        merged: true,
        merged_at: '2026-11-04T10:30:00Z',
      });
    });
    return { gh, merge };
  }

  it("merges the worktree's pull request through the panel's merge, keyed, and answers it read afresh", async () => {
    const { gh, merge } = mergingGitHub();
    const d = deps(gh, { merge });
    const pull = await mergeWebCorePullRequest(SESSION, MERGE, d);
    expect(CorePullRequestSchema.parse(pull)).toMatchObject({
      pullRequestId: PR_12,
      number: 12,
    });
    expect(d.merge).toHaveBeenCalledWith(TARGET, {
      expectedPrNumber: 12,
      expectedBaseBranch: 'main',
      expectedHeadBranch: 'feature/login',
      expectedHeadSha: HEAD,
      // Exactly the method checked, never one GitHub prefers by the write.
      method: 'merge',
    });
    expect(d.withIdempotency).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ name: 'core.pullRequest.merge' }),
      'key-1',
      expect.objectContaining({ expectedHeadSha: HEAD }),
      expect.any(Function),
    );
  });

  it('answers projectionUnavailable, storing nothing, when the read after the merge still shows it open', async () => {
    // A detail read that started before the merge: still open, no merge.
    const d = deps(github());
    expect(
      await outcome(mergeWebCorePullRequest(SESSION, MERGE, d)),
    ).toMatchObject({
      error: {
        code: 'core.pullRequest.projectionUnavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(d.merge).toHaveBeenCalled();
  });

  it("refuses another user's pull request before GitHub and the idempotency store", async () => {
    const d = deps(github(), {
      resolveTarget: jest
        .fn()
        .mockRejectedValue(new CloudPullRequestError('not-found')),
    });
    expect(
      await outcome(mergeWebCorePullRequest(SESSION, MERGE, d)),
    ).toMatchObject({
      error: {
        kind: 'failed_precondition',
        code: 'core.pullRequest.repositoryUnavailable',
      },
    });
    for (const call of [
      d.openGitHub,
      d.mergeMethod,
      d.merge,
      d.withIdempotency,
    ])
      expect(call).not.toHaveBeenCalled();
  });

  it("merges without a strategy by the repository's preferred method, as the panel does", async () => {
    const { gh, merge } = mergingGitHub();
    const d = deps(gh, {
      merge,
      mergeMethod: jest.fn().mockResolvedValue('squash'),
    });
    const unstated = {
      pullRequestId: PR_12,
      expectedRevision: MERGE.expectedRevision,
      expectedHeadSha: HEAD,
      ...KEY,
    };
    await mergeWebCorePullRequest(SESSION, unstated, d);
    expect(d.merge).toHaveBeenCalledWith(
      TARGET,
      expect.objectContaining({ method: 'squash' }),
    );
  });

  it("answers the panel's refusal of a merge method that changed as capability_unavailable", async () => {
    const d = deps(github(), {
      merge: jest.fn().mockRejectedValue(
        new CloudPullRequestError('stale-state', {
          cause: CLOUD_PULL_REQUEST_MERGE_METHOD_CHANGED,
        }),
      ),
    });
    expect(
      await outcome(mergeWebCorePullRequest(SESSION, MERGE, d)),
    ).toMatchObject({
      error: {
        kind: 'capability_unavailable',
        retry: { kind: 'after_refresh' },
      },
    });
  });

  it('merges nothing once the deadline has passed, here or in the panel right before its write', async () => {
    // Passed while the call waited: refused before the panel's merge.
    const late = deps(github());
    expect(
      await outcome(
        mergeWebCorePullRequest(
          SESSION,
          {
            ...MERGE,
            _meta: {
              idempotencyKey: 'key-1',
              deadlineAt: '2000-01-01T00:00:00Z',
            },
          },
          late,
        ),
      ),
    ).toMatchObject({
      error: {
        kind: 'deadline_exceeded',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(late.merge).not.toHaveBeenCalled();
    // Passed during the panel's readiness reads: its refusal, before the write.
    const deadlineAt = '2999-01-01T00:00:00Z';
    const during = deps(github(), {
      merge: jest.fn().mockRejectedValue(
        new CloudPullRequestError('cancelled', {
          cause: CLOUD_PULL_REQUEST_DEADLINE_PASSED,
        }),
      ),
    });
    expect(
      await outcome(
        mergeWebCorePullRequest(
          SESSION,
          { ...MERGE, _meta: { idempotencyKey: 'key-1', deadlineAt } },
          during,
        ),
      ),
    ).toMatchObject({
      error: {
        kind: 'deadline_exceeded',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(during.merge).toHaveBeenCalledWith(
      TARGET,
      expect.objectContaining({ deadlineAt: Date.parse(deadlineAt) }),
    );
  });

  it('answers a moved revision or head, and a method the panel does not merge with, before merging', async () => {
    for (const [params, error] of [
      [
        { ...MERGE, expectedRevision: 1 },
        { kind: 'conflict', code: 'core.pullRequest.merge.revisionConflict' },
      ],
      [
        { ...MERGE, expectedHeadSha: 'c'.repeat(40) },
        { kind: 'conflict', code: 'core.pullRequest.merge.headMismatch' },
      ],
      [
        { ...MERGE, strategy: 'squash' as const },
        { kind: 'capability_unavailable' },
      ],
      [
        { ...MERGE, expectedHeadSha: 'abc1234' },
        { kind: 'capability_unavailable' },
      ],
    ] as const) {
      const d = deps(github());
      expect(
        await outcome(mergeWebCorePullRequest(SESSION, params, d)),
      ).toMatchObject({ error });
      expect(d.merge).not.toHaveBeenCalled();
    }
  });

  it('refuses a pinned base or head branch the pull request no longer has, as the pr/action merge does, writing nothing', async () => {
    const PINNED = {
      ...MERGE,
      expectedBaseBranch: 'main',
      expectedHeadBranch: 'feature/login',
    };
    // Pins that match merge as before.
    const { gh: same, merge } = mergingGitHub();
    const d = deps(same, { merge });
    await mergeWebCorePullRequest(SESSION, PINNED, d);
    expect(d.merge).toHaveBeenCalledWith(
      TARGET,
      expect.objectContaining({
        expectedBaseBranch: 'main',
        expectedHeadBranch: 'feature/login',
      }),
    );
    for (const pins of [
      { expectedBaseBranch: 'release' },
      { expectedHeadBranch: 'feature/other' },
    ]) {
      const gh = github();
      // The route's merge service, as pr/action calls it.
      const routeMerge = (
        target: CloudPullRequestTarget,
        expected: Parameters<typeof mergeCloudPullRequest>[1],
      ) =>
        mergeCloudPullRequest(target, expected, {
          openGitHub: jest.fn().mockResolvedValue(gh.client),
          refresh: jest.fn(),
          fetchBase: jest.fn(),
          readBase: jest.fn(),
          updateWorktreeBase: jest.fn(),
        });
      await expect(
        routeMerge(TARGET, {
          expectedPrNumber: 12,
          expectedBaseBranch: 'main',
          expectedHeadBranch: 'feature/login',
          expectedHeadSha: HEAD,
          ...pins,
        }),
      ).rejects.toMatchObject({ code: 'stale-state' });
      expect(
        await outcome(
          mergeWebCorePullRequest(
            SESSION,
            { ...PINNED, ...pins },
            deps(gh, { merge: jest.fn(routeMerge) }),
          ),
        ),
      ).toMatchObject({
        error: {
          kind: 'conflict',
          code: 'core.pullRequest.merge.headMismatch',
        },
      });
      expect(gh.writes).toEqual([]);
    }
  });

  it("maps the panel's merge refusals to the catalog codes", async () => {
    const answer = (error: CloudPullRequestError) =>
      outcome(
        mergeWebCorePullRequest(
          SESSION,
          MERGE,
          deps(github(), { merge: jest.fn().mockRejectedValue(error) }),
        ),
      );
    expect(
      await answer(new CloudPullRequestError('merge-not-ready')),
    ).toMatchObject({
      error: {
        kind: 'failed_precondition',
        code: 'core.pullRequest.merge.notMergeable',
      },
    });
    expect(
      await answer(new CloudPullRequestError('merge-queue-required')),
    ).toMatchObject({
      error: {
        kind: 'failed_precondition',
        code: 'core.pullRequest.merge.mergeQueueRequired',
      },
    });
    // GitHub's head guard refused it: the head moved after the read.
    expect(
      await answer(new CloudPullRequestError('stale-state')),
    ).toMatchObject({
      error: {
        kind: 'conflict',
        code: 'core.pullRequest.merge.headMismatch',
      },
    });
    expect(
      await answer(new CloudPullRequestError('github-unavailable')),
    ).toMatchObject({
      error: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
  });

  it('answers a closed pull request as not mergeable, and one merged at the head as done', async () => {
    const closed = deps(github({ pull: { state: 'closed' } }));
    expect(
      await outcome(mergeWebCorePullRequest(SESSION, MERGE, closed)),
    ).toMatchObject({
      error: { code: 'core.pullRequest.merge.notMergeable' },
    });
    expect(closed.merge).not.toHaveBeenCalled();
    // A retry after a lost answer: merging moved the revision.
    const merged = deps(
      github({ pull: { state: 'closed', merged_at: '2026-11-04T11:00:00Z' } }),
    );
    expect(await mergeWebCorePullRequest(SESSION, MERGE, merged)).toMatchObject(
      { state: 'merged' },
    );
    expect(merged.merge).toHaveBeenCalled();
  });
});

describe('catalog edge cases', () => {
  it('projects checks GitHub withholds from the credential as none', async () => {
    const pull = await getWebCorePullRequest(
      SESSION,
      { pullRequestId: PR_12, refresh: false },
      deps(github({ checksWithheld: true })),
    );
    expect(pull.checks).toEqual([]);
  });

  it('drops a listed pull request that closed before its fresh read', async () => {
    const page = await listWebCorePullRequests(
      SESSION,
      {
        integrationId: null,
        repositoryId: REPOSITORY_ID,
        states: ['open'],
        cursor: null,
        limit: 10,
      },
      deps(github({ pull: { state: 'closed' } })),
    );
    expect(page.pullRequests).toEqual([]);
  });

  it('answers a repository GitHub hides from a list with a list code', async () => {
    expect(
      await outcome(
        listWebCorePullRequests(
          SESSION,
          {
            integrationId: null,
            repositoryId: REPOSITORY_ID,
            states: ['open'],
            cursor: null,
            limit: 10,
          },
          deps(github({ fail: new CloudPullRequestError('github-forbidden') })),
        ),
      ),
    ).toMatchObject({
      error: {
        kind: 'failed_precondition',
        code: 'core.pullRequest.repositoryUnavailable',
      },
    });
  });
});

describe('error families', () => {
  it('refuses a blank title before any read', async () => {
    const d = deps(github());
    expect(
      await outcome(
        createWebCorePullRequest(SESSION, { ...CREATE, title: '  ' }, d),
      ),
    ).toMatchObject({ error: { kind: 'invalid_argument' } });
    expect(d.resolveTarget).not.toHaveBeenCalled();
  });

  it("refuses a title or body past GitHub's limits before any read", async () => {
    const d = deps(github());
    for (const params of [
      { ...CREATE, title: 'x'.repeat(257) },
      { ...CREATE, body: 'x'.repeat(65_537) },
    ])
      expect(
        await outcome(createWebCorePullRequest(SESSION, params, d)),
      ).toMatchObject({ error: { kind: 'invalid_argument' } });
    expect(d.resolveTarget).not.toHaveBeenCalled();
  });

  it("leaves a defect that is not GitHub's to the dispatcher", async () => {
    await expect(
      getWebCorePullRequest(
        SESSION,
        { pullRequestId: PR_12, refresh: false },
        deps(github({ fail: new TypeError('bug') })),
      ),
    ).rejects.toThrow(TypeError);
  });

  it('answers a GitHub App to install as an unavailable repository, not a missing pull request', async () => {
    expect(
      await outcome(
        getWebCorePullRequest(
          SESSION,
          { pullRequestId: PR_12, refresh: false },
          deps(
            github({
              fail: new GitHubCloudConnectionError(
                'github-cloud-needs-install',
              ),
            }),
          ),
        ),
      ),
    ).toMatchObject({
      error: {
        kind: 'failed_precondition',
        code: 'core.pullRequest.repositoryUnavailable',
      },
    });
  });

  it('never answers a read with a create-only code', async () => {
    expect(
      await outcome(
        getWebCorePullRequest(
          SESSION,
          { pullRequestId: PR_12, refresh: false },
          deps(github({ fail: new CloudPullRequestError('stale-state') })),
        ),
      ),
    ).toEqual({
      ok: false,
      error: expect.not.objectContaining({ code: expect.anything() }),
    });
  });
});

// The resolver is every operation's only owner gate: the handlers above
// inject it, so its refusals are pinned here against injected rows.
describe("the owner gate: the caller's own worktree repository", () => {
  const WORKTREE = '22222222-2222-4222-8222-222222222222';
  const ORGANIZATION = { id: 3, externalId: 'org-3' };
  const OWNED: CloudPullRequestOwnedWorktree = {
    externalId: WORKTREE,
    workspaceExternalId: 'ws-1',
    coreAccountId: 'account-1',
    gitCoreSessionId: 'git-session-1',
    ownerOrganization: ORGANIZATION,
    ready: true,
    combining: false,
  };
  const ROW: CloudPullRequestRepositoryRow = {
    externalId: 'wtr-1',
    coreRepoId: '33333333-3333-4333-8333-333333333333',
    checkoutState: 'READY',
    branchName: 'feature/login',
    baseBranch: 'main',
    ownerLogin: 'acme',
    repoName: 'app',
    providerRepoId: '1001',
    subdirectoryName: 'app',
  };

  function gate(
    worktree: CloudPullRequestOwnedWorktree | null = OWNED,
    overrides: Partial<CloudPullRequestWorktreeTargetDeps> = {},
  ): CloudPullRequestWorktreeTargetDeps {
    return {
      readWorktree: jest.fn().mockResolvedValue(worktree),
      readRepositories: jest.fn().mockResolvedValue([ROW]),
      isWorkOwner: jest.fn().mockResolvedValue(true),
      ...overrides,
    };
  }

  async function codeOf(
    userId: number,
    repositoryId: string,
    d: CloudPullRequestWorktreeTargetDeps,
  ): Promise<string | null> {
    try {
      await resolveCloudPullRequestWorktreeTarget(
        userId,
        WORKTREE,
        repositoryId,
        d,
      );
      return null;
    } catch (error) {
      return error instanceof CloudPullRequestError ? error.code : 'untyped';
    }
  }

  it("reads readiness and combining from the caller's own worktree row", async () => {
    const row = {
      externalId: WORKTREE,
      gitCoreSessionId: 'git-session-1',
      state: 'READY',
      archivedAt: null,
      sandboxRecoveryNeededAt: null,
      activeCombineId: null,
      cloudWorkspace: {
        externalId: 'ws-1',
        archivedAt: null,
        ownerOrganization: ORGANIZATION,
        account: { coreContextAccountId: 'account-1' },
      },
    };
    const read = jest.mocked(readOwnedWorktreeRow);
    const owned = async (overrides: object) => {
      read.mockResolvedValueOnce({ ...row, ...overrides } as never);
      return readOwnedWorktreeFromDatabase(7, WORKTREE);
    };
    expect(await owned({})).toEqual(OWNED);
    expect(read).toHaveBeenLastCalledWith(7, WORKTREE);
    expect(await owned({ state: 'PROVISIONING' })).toMatchObject({
      ready: false,
    });
    expect(await owned({ archivedAt: new Date(0) })).toMatchObject({
      ready: false,
    });
    expect(await owned({ sandboxRecoveryNeededAt: new Date(0) })).toMatchObject(
      { ready: false },
    );
    expect(
      await owned({
        cloudWorkspace: { ...row.cloudWorkspace, archivedAt: new Date(0) },
      }),
    ).toMatchObject({ ready: false });
    expect(await owned({ activeCombineId: 'combine-1' })).toMatchObject({
      combining: true,
    });
    read.mockResolvedValueOnce(null);
    expect(await readOwnedWorktreeFromDatabase(8, WORKTREE)).toBeNull();
  });

  it("resolves the owner's repository through the worktree's git session", async () => {
    const d = gate();
    await expect(
      resolveCloudPullRequestWorktreeTarget(7, WORKTREE, 'wtr-1', d),
    ).resolves.toMatchObject({
      userId: 7,
      coreSessionId: 'git-session-1',
      worktreeExternalId: WORKTREE,
      repository: { externalId: 'wtr-1', githubRepositoryId: '1001' },
    });
    expect(d.readWorktree).toHaveBeenCalledWith(7, WORKTREE);
    expect(d.isWorkOwner).toHaveBeenCalledWith(7, ORGANIZATION);
  });

  it('refuses another user, a departed owner and another repository alike', async () => {
    expect(await codeOf(8, 'wtr-1', gate(null))).toBe('not-found');
    const departed = gate(OWNED, {
      isWorkOwner: jest.fn().mockResolvedValue(false),
    });
    expect(await codeOf(7, 'wtr-1', departed)).toBe('not-found');
    expect(departed.readRepositories).not.toHaveBeenCalled();
    expect(await codeOf(7, 'wtr-9', gate())).toBe('not-found');
  });

  it("resolves a Git checkout scope in the worktree's own project only", async () => {
    const scoped = async (repoId?: string, workspaceId = 'ws-1') =>
      (
        await resolveCloudPullRequestWorktreeTarget(
          7,
          WORKTREE,
          { workspaceId, ...(repoId === undefined ? {} : { repoId }) },
          gate(),
        )
      ).repository.externalId;
    for (const repoId of [
      undefined,
      '__workspace_root__',
      'wtr-1',
      ROW.coreRepoId ?? '',
    ])
      expect(await scoped(repoId)).toBe('wtr-1');
    await expect(scoped('other')).rejects.toMatchObject({ code: 'not-found' });
    const elsewhere = gate();
    await expect(
      resolveCloudPullRequestWorktreeTarget(
        7,
        WORKTREE,
        { workspaceId: 'ws-2' },
        elsewhere,
      ),
    ).rejects.toMatchObject({ code: 'not-found' });
    expect(elsewhere.readRepositories).not.toHaveBeenCalled();
  });

  it('lists every repository, the root first, for a worktree-wide refresh', async () => {
    const second = { ...ROW, externalId: 'wtr-2', subdirectoryName: 'web' };
    const d = gate(OWNED, {
      readRepositories: jest.fn().mockResolvedValue([ROW, second]),
    });
    const target = await resolveCloudPullRequestWorktreeTarget(
      7,
      WORKTREE,
      { workspaceId: 'ws-1', everyRepository: true },
      d,
    );
    expect(target.repository.externalId).toBe('wtr-1');
    expect(target.repositories?.map((entry) => entry.externalId)).toEqual([
      'wtr-1',
      'wtr-2',
    ]);
    // A single-repository worktree stays one repository, as the route's.
    expect(
      (
        await resolveCloudPullRequestWorktreeTarget(
          7,
          WORKTREE,
          { workspaceId: 'ws-1', everyRepository: true },
          gate(),
        )
      ).repositories,
    ).toBeUndefined();
  });

  it('refuses a combining, unready or sessionless worktree and an unready checkout', async () => {
    expect(await codeOf(7, 'wtr-1', gate({ ...OWNED, combining: true }))).toBe(
      'worktree-busy',
    );
    expect(await codeOf(7, 'wtr-1', gate({ ...OWNED, ready: false }))).toBe(
      'repository-not-ready',
    );
    expect(
      await codeOf(7, 'wtr-1', gate({ ...OWNED, gitCoreSessionId: null })),
    ).toBe('repository-not-ready');
    expect(
      await codeOf(
        7,
        'wtr-1',
        gate(OWNED, {
          readRepositories: jest
            .fn()
            .mockResolvedValue([{ ...ROW, checkoutState: 'PENDING' }]),
        }),
      ),
    ).toBe('repository-not-ready');
  });
});

// The cloud seams the handlers inject, run for real: the panel's create and
// its branch sample, which this change extends.
describe('the cloud pull request seams this core relies on', () => {
  const SHA = 'a'.repeat(40);
  const SEAM_TARGET: CloudPullRequestTarget = {
    userId: 7,
    coreAccountId: 'account-1',
    coreSessionId: 'session-1',
    worktreeExternalId: 'wt-1',
    repository: {
      externalId: 'wtr-1',
      coreRepoId: 'repo-1',
      owner: 'acme',
      name: 'app',
      githubRepositoryId: '1001',
      branchName: 'feature/login',
      baseBranch: 'main',
    },
  };
  const panelPull = {
    number: 12,
    html_url: 'https://github.com/acme/app/pull/12',
    state: 'open',
    draft: false,
    merged_at: null,
    created_at: '2026-10-16T10:00:00Z',
    updated_at: '2026-10-16T11:00:00Z',
    title: 'Mine',
    body: 'Why',
    head: { ref: 'feature/login', sha: SHA, repo: { id: 1001 } },
    base: { ref: 'main', sha: 'b'.repeat(40), repo: { id: 1001 } },
    mergeable: true,
    mergeable_state: 'clean',
  };

  /** GitHub for the panel's create: no open pull request until it posts. */
  function panelGitHub() {
    const posts: unknown[] = [];
    let pulls: unknown[] = [];
    const reads: Record<string, () => unknown> = {
      '/repos/acme/app/branches/': () => ({ commit: { sha: SHA } }),
      '/repos/acme/app/pulls?': () => pulls,
      '/repos/acme/app/pulls/12/reviews': () => [],
      '/repos/acme/app/pulls/12': () => panelPull,
      [`/repos/acme/app/commits/${SHA}/check-runs`]: () => ({
        total_count: 0,
        check_runs: [],
      }),
      [`/repos/acme/app/commits/${SHA}/status`]: () => ({
        sha: SHA,
        state: 'pending',
        total_count: 0,
        statuses: [],
      }),
    };
    const client: GitHubUserClient = {
      get: async (path, parse) => {
        if (path === '/repos/acme/app')
          return parse({ id: 1001, permissions: { pull: true, push: true } });
        const key = Object.keys(reads).find((prefix) =>
          path.startsWith(prefix),
        );
        if (key === undefined) throw new Error(`unexpected read ${path}`);
        return parse(reads[key]());
      },
      send: async (_method, path, body, parse) => {
        if (path === '/graphql')
          return parse({
            data: {
              repository: {
                pullRequest: { reviewThreads: { totalCount: 0, nodes: [] } },
              },
            },
          });
        posts.push(body);
        pulls = [panelPull];
        return parse(panelPull);
      },
    };
    return { client, posts };
  }

  function panelDeps(
    client: GitHubUserClient,
    overrides: Partial<CloudPullRequestDeps['core']> = {},
  ): CloudPullRequestDeps {
    return {
      openGitHub: jest.fn().mockResolvedValue(client),
      core: {
        getSessionGitStatus: jest.fn().mockResolvedValue({
          sandboxId: 's',
          generation: 'g',
          sampledAt: 'x',
          repositories: [
            {
              state: 'OK',
              repoId: 'repo-1',
              branch: 'feature/login',
              headSha: SHA,
              upstream: null,
              ahead: 0,
              behind: 0,
              dirty: false,
            },
          ],
        }),
        getSessionGitChangeSet: jest.fn(),
        getSessionGitDiff: jest.fn(),
        ...overrides,
      },
      store: { recordLastPullRequest: jest.fn().mockResolvedValue(undefined) },
      generateContent: jest.fn(),
      now: () => Date.parse('2026-10-16T12:00:00Z'),
    };
  }

  it("posts the caller's title and body and generates none", async () => {
    const gh = panelGitHub();
    const d = panelDeps(gh.client);
    const view = await createCloudPullRequest(
      SEAM_TARGET,
      {
        expectedBaseBranch: 'main',
        expectedHeadBranch: 'feature/login',
        expectedHeadSha: SHA,
        content: { title: 'Mine', body: 'Why' },
      },
      d,
    );
    expect(gh.posts).toEqual([
      expect.objectContaining({ title: 'Mine', body: 'Why', base: 'main' }),
    ]);
    expect(view.status?.number).toBe(12);
    expect(d.generateContent).not.toHaveBeenCalled();
  });

  it('generates the title and body when the caller gives none, from the committed changes', async () => {
    const gh = panelGitHub();
    const d = {
      ...panelDeps(gh.client),
      generateContent: jest
        .fn()
        .mockResolvedValue({ title: 'Generated', body: 'From the diff' }),
    };
    await createCloudPullRequest(
      SEAM_TARGET,
      {
        expectedBaseBranch: 'main',
        expectedHeadBranch: 'feature/login',
        expectedHeadSha: SHA,
      },
      d,
    );
    // The change set read fails here, so the inputs are the empty fallback.
    expect(d.generateContent).toHaveBeenCalledWith({
      branchName: 'feature/login',
      baseBranch: 'main',
      files: [],
      diffs: [],
    });
    expect(gh.posts).toEqual([
      expect.objectContaining({ title: 'Generated', body: 'From the diff' }),
    ]);
  });

  it("posts nothing past the caller's deadline", async () => {
    const gh = panelGitHub();
    await expect(
      createCloudPullRequest(
        SEAM_TARGET,
        {
          expectedBaseBranch: 'main',
          expectedHeadBranch: 'feature/login',
          expectedHeadSha: SHA,
          content: { title: 'Mine', body: 'Why' },
          // panelDeps' clock reads 12:00.
          deadlineAt: Date.parse('2026-10-16T11:59:59Z'),
        },
        panelDeps(gh.client),
      ),
    ).rejects.toMatchObject({ code: 'cancelled' });
    expect(gh.posts).toEqual([]);
  });

  it('marks a recorded name that now names another repository', async () => {
    const gh = panelGitHub();
    const replaced: GitHubUserClient = {
      ...gh.client,
      get: async (path, parse) =>
        path === '/repos/acme/app'
          ? parse({ id: 2002, permissions: { pull: true, push: true } })
          : gh.client.get(path, parse),
    };
    await expect(
      createCloudPullRequest(
        SEAM_TARGET,
        {
          expectedBaseBranch: 'main',
          expectedHeadBranch: 'feature/login',
          expectedHeadSha: SHA,
          content: { title: 'Mine', body: 'Why' },
        },
        panelDeps(replaced),
      ),
    ).rejects.toMatchObject({
      code: 'stale-state',
      cause: CLOUD_PULL_REQUEST_REPOSITORY_REPLACED,
    });
    expect(gh.posts).toEqual([]);
  });

  it('answers a head branch GitHub does not have as headMissing and a moved one as headMismatch', async () => {
    const branchHead = (head: () => unknown): GitHubUserClient => {
      const { client } = panelGitHub();
      return {
        ...client,
        get: async (path, parse) =>
          path.startsWith('/repos/acme/app/branches/')
            ? parse(head())
            : client.get(path, parse),
      };
    };
    const missing = branchHead(() => {
      throw new GitHubApiError('missing', 404, false, 'not-found');
    });
    const moved = branchHead(() => ({ commit: { sha: 'd'.repeat(40) } }));
    const expectation = {
      expectedBaseBranch: 'main',
      expectedHeadBranch: 'feature/login',
      expectedHeadSha: SHA,
      content: { title: 'Mine', body: 'Why' },
    };
    await expect(
      createCloudPullRequest(SEAM_TARGET, expectation, panelDeps(missing)),
    ).rejects.toMatchObject({
      code: 'stale-state',
      cause: CLOUD_PULL_REQUEST_HEAD_MISSING,
    });
    const answer = (client: GitHubUserClient) =>
      outcome(
        createWebCorePullRequest(
          SESSION,
          CREATE,
          deps(github(), {
            resolveTarget: jest.fn().mockResolvedValue(SEAM_TARGET),
            create: (target, expected) =>
              createCloudPullRequest(target, expected, panelDeps(client)),
          }),
        ),
      );
    expect(await answer(missing)).toMatchObject({
      error: {
        kind: 'failed_precondition',
        code: 'core.pullRequest.create.headMissing',
        retry: { kind: 'after_refresh' },
      },
    });
    expect(await answer(moved)).toMatchObject({
      error: { kind: 'conflict', code: 'core.pullRequest.create.headMismatch' },
    });
  });

  it("the panel's merge uses exactly the asked method, refusing one the repository no longer prefers", async () => {
    const gh = panelGitHub();
    const squashOnly: GitHubUserClient = {
      ...gh.client,
      get: async (path, parse) =>
        path === '/repos/acme/app'
          ? parse({
              id: 1001,
              permissions: { pull: true, push: true },
              allow_merge_commit: false,
            })
          : gh.client.get(path, parse),
    };
    await expect(
      mergeCloudPullRequest(
        SEAM_TARGET,
        {
          expectedPrNumber: 12,
          expectedBaseBranch: 'main',
          expectedHeadBranch: 'feature/login',
          expectedHeadSha: SHA,
          method: 'merge',
        },
        {
          openGitHub: jest.fn().mockResolvedValue(squashOnly),
          refresh: jest.fn(),
          fetchBase: jest.fn(),
          readBase: jest.fn(),
          updateWorktreeBase: jest.fn(),
        },
      ),
    ).rejects.toMatchObject({
      code: 'stale-state',
      cause: CLOUD_PULL_REQUEST_MERGE_METHOD_CHANGED,
    });
    expect(gh.posts).toEqual([]);
  });

  it('samples the branch without waking, else falls back to the recorded one', async () => {
    const { client } = panelGitHub();
    const awake = panelDeps(client);
    expect(await readCloudPullRequestBranch(SEAM_TARGET, awake)).toBe(
      'feature/login',
    );
    expect(awake.core.getSessionGitStatus).toHaveBeenCalledWith(
      'account-1',
      'session-1',
      { key: 'cloud', wake: false, repoId: 'repo-1' },
    );
    const asleep = panelDeps(client, {
      getSessionGitStatus: jest
        .fn()
        .mockRejectedValue(new CoreApiError(409, 'asleep')),
    });
    expect(
      await readCloudPullRequestBranch(
        {
          ...SEAM_TARGET,
          repository: { ...SEAM_TARGET.repository, branchName: 'recorded' },
        },
        asleep,
      ),
    ).toBe('recorded');
  });

  it('pages review threads up to the pages asked for', async () => {
    const after: unknown[] = [];
    const client: GitHubUserClient = {
      get: async () => {
        throw new Error('unexpected read');
      },
      send: async (_method, _path, body, parse) => {
        const cursor =
          typeof body === 'object' && body !== null && 'variables' in body
            ? body.variables
            : null;
        after.push(cursor);
        const first = after.length === 1;
        return parse({
          data: {
            repository: {
              pullRequest: {
                reviewDecision: null,
                reviewThreads: {
                  totalCount: 150,
                  nodes: Array.from({ length: first ? 100 : 50 }, (_, at) => ({
                    isResolved: at % 2 === 0,
                  })),
                  pageInfo: {
                    hasNextPage: first,
                    endCursor: first ? 'c100' : null,
                  },
                },
              },
            },
          },
        });
      },
    };
    const ref = { owner: 'acme', repo: 'app', number: 12 };
    expect(await readReviewSummary(client, ref, { maxPages: 10 })).toEqual({
      decision: null,
      threadCount: 150,
      unresolvedThreadCount: 75,
    });
    expect(after).toEqual([
      expect.objectContaining({ after: null }),
      expect.objectContaining({ after: 'c100' }),
    ]);
    // The panel's one page leaves a larger count unknown, as before.
    after.length = 0;
    expect(await readReviewSummary(client, ref)).toMatchObject({
      unresolvedThreadCount: null,
    });
    expect(after).toHaveLength(1);
  });

  it('reads an unknown review decision as none and still counts threads', async () => {
    const client: GitHubUserClient = {
      get: async () => {
        throw new Error('unexpected read');
      },
      send: async (_method, _path, _body, parse) =>
        parse({
          data: {
            repository: {
              pullRequest: {
                reviewDecision: 'SOMETHING_NEW',
                reviewThreads: {
                  totalCount: 2,
                  nodes: [{ isResolved: false }, { isResolved: true }],
                },
              },
            },
          },
        }),
    };
    expect(
      await readReviewSummary(client, {
        owner: 'acme',
        repo: 'app',
        number: 12,
      }),
    ).toEqual({ decision: null, threadCount: 2, unresolvedThreadCount: 1 });
  });
});

describe('core.pullRequest.refresh', () => {
  const SECOND = '44444444-4444-4444-8444-444444444444';
  const SCOPE = { workspaceId: 'ws-1', worktreeId: WORKTREE };
  const REFRESHED = '2026-11-04T10:05:00.000Z';
  const MULTI: CloudPullRequestTarget = {
    ...TARGET,
    repository: { ...TARGET.repository, manifestId: '__workspace_root__' },
    repositories: [
      { ...TARGET.repository, manifestId: '__workspace_root__' },
      {
        ...TARGET.repository,
        externalId: SECOND,
        coreRepoId: 'mount-2',
        name: 'web',
        manifestId: 'web',
      },
    ],
  };
  const open = {
    prLookupAvailable: true,
    baseBranch: 'main',
    headBranch: 'feature/login',
    canCreate: false,
    createBlockedReason: 'pr_open',
    mergeWarning: false,
    headSha: HEAD,
    prHeadSha: HEAD,
    dirty: false,
    ahead: 0,
    behind: 0,
    published: true,
  } as const;
  function view(
    repos: CloudPullRequestView['actions']['repos'],
  ): CloudPullRequestView {
    return {
      status: { worktreeLocalId: WORKTREE },
      git: null,
      actions: { busy: false, repos },
      refreshedAt: REFRESHED,
    };
  }

  it("refreshes every repository of the caller's worktree through the panel's refresh", async () => {
    const refresh = jest.fn().mockResolvedValue(
      view([
        {
          ...open,
          repoId: '__workspace_root__',
          repoName: 'app',
          status: {
            number: 12,
            url: 'https://github.com/acme/app/pull/12',
            state: 'draft',
            baseRefName: 'main',
            title: 'Add login',
            checkStatus: 'failing',
            checkDetails: [
              {
                name: 'build',
                status: 'failure',
                detailsUrl: 'https://ci/build',
                executionState: 'failure',
              },
              { name: 'lint', status: 'pending' },
            ],
            reviewStatus: 'changes-requested',
            labels: [],
            hasConflicts: true,
            commentCount: 2,
            unresolvedReviewThreadCount: 1,
            updatedAt: UPDATED,
            mergeReady: false,
          },
          canMerge: false,
          mergeBlockedReason: 'draft',
          mergeWarning: true,
          // The sandbox is behind the pull request's head.
          prHeadSha: BASE,
          dirty: true,
          ahead: 2,
          behind: 1,
          commitsAhead: true,
        },
        // Its read was refused: shown, offering nothing.
        {
          repoId: 'web',
          repoName: 'web',
          status: null,
          prLookupAvailable: false,
          baseBranch: 'main',
          headBranch: 'feature/login',
          canCreate: false,
          createBlockedReason: 'pr_status_unavailable',
          canMerge: false,
          mergeBlockedReason: 'not_ready',
          mergeWarning: false,
        },
      ]),
    );
    const d = deps(github(), {
      resolveTarget: jest.fn().mockResolvedValue(MULTI),
      refresh,
    });

    const result = await refreshWebCorePullRequests(
      SESSION,
      { scope: SCOPE },
      d,
    );

    expect(CorePullRequestRefreshResultSchema.parse(result)).toEqual({
      repositories: [
        {
          repositoryId: REPOSITORY_ID,
          repoName: 'app',
          available: true,
          pullRequestId: PR_12,
          pullRequest: {
            number: 12,
            url: 'https://github.com/acme/app/pull/12',
            state: 'open',
            draft: true,
            title: 'Add login',
            checkStatus: 'failing',
            checks: [
              {
                name: 'build',
                status: 'failure',
                url: 'https://ci/build',
              },
              { name: 'lint', status: 'pending', url: null },
            ],
            reviewDecision: 'changes_requested',
            hasConflicts: true,
            mergeReady: false,
            unresolvedReviewThreadCount: 1,
            revision: Date.parse(UPDATED),
          },
          baseBranch: 'main',
          headBranch: 'feature/login',
          headSha: HEAD,
          prHeadSha: BASE,
          dirty: true,
          ahead: 2,
          behind: 1,
          published: true,
          commitsAheadOfBase: true,
          canCreate: false,
          createBlockedReason: 'pr_open',
          canMerge: false,
          mergeBlockedReason: 'draft',
          mergeWarning: true,
        },
        {
          repositoryId: `cloudrepo1.${WORKTREE}.${SECOND}`,
          repoName: 'web',
          available: false,
          pullRequestId: null,
          pullRequest: null,
          baseBranch: 'main',
          headBranch: 'feature/login',
          headSha: null,
          prHeadSha: null,
          dirty: false,
          ahead: null,
          behind: null,
          published: false,
          commitsAheadOfBase: null,
          canCreate: false,
          createBlockedReason: 'pr_status_unavailable',
          canMerge: false,
          mergeBlockedReason: 'not_ready',
          mergeWarning: false,
        },
      ],
      refreshedAt: REFRESHED,
    });
    expect(d.resolveTarget).toHaveBeenCalledWith(7, WORKTREE, {
      workspaceId: 'ws-1',
      everyRepository: true,
    });
    expect(refresh).toHaveBeenCalledWith(MULTI);
    expect(d.refreshRepository).not.toHaveBeenCalled();
  });

  it('refreshes only the repository repoId names', async () => {
    const refreshRepository = jest.fn().mockResolvedValue(
      view([
        {
          ...open,
          repoId: REPOSITORY,
          repoName: 'app',
          status: {
            number: 12,
            url: 'https://github.com/acme/app/pull/12',
            state: 'open',
            title: 'Add login',
            checkStatus: 'passing',
            reviewStatus: 'pending',
            hasConflicts: false,
            updatedAt: UPDATED,
            mergeReady: true,
          },
          canMerge: true,
        },
      ]),
    );
    const d = deps(github(), { refreshRepository });

    const result = await refreshWebCorePullRequests(
      SESSION,
      { scope: SCOPE, repoId: REPOSITORY },
      d,
    );

    expect(CorePullRequestRefreshResultSchema.parse(result)).toEqual({
      repositories: [
        {
          repositoryId: REPOSITORY_ID,
          repoName: 'app',
          available: true,
          pullRequestId: PR_12,
          pullRequest: {
            number: 12,
            url: 'https://github.com/acme/app/pull/12',
            state: 'open',
            draft: false,
            title: 'Add login',
            checkStatus: 'passing',
            checks: [],
            reviewDecision: 'review_required',
            hasConflicts: false,
            mergeReady: true,
            // Unknown: the panel warns, as on desktop.
            unresolvedReviewThreadCount: null,
            revision: Date.parse(UPDATED),
          },
          baseBranch: 'main',
          headBranch: 'feature/login',
          headSha: HEAD,
          prHeadSha: HEAD,
          dirty: false,
          ahead: 0,
          behind: 0,
          published: true,
          commitsAheadOfBase: null,
          canCreate: false,
          createBlockedReason: 'pr_open',
          canMerge: true,
          mergeWarning: false,
        },
      ],
      refreshedAt: REFRESHED,
    });
    expect(d.resolveTarget).toHaveBeenCalledWith(7, WORKTREE, {
      workspaceId: 'ws-1',
      repoId: REPOSITORY,
    });
    expect(refreshRepository).toHaveBeenCalledWith(TARGET);
    expect(d.refresh).not.toHaveBeenCalled();
  });

  it("maps the panel's refresh refusals to the catalog's typed errors", async () => {
    const answer = (error: CloudPullRequestError) =>
      outcome(
        refreshWebCorePullRequests(
          SESSION,
          { scope: SCOPE },
          deps(github(), { refresh: jest.fn().mockRejectedValue(error) }),
        ),
      );
    expect(
      await answer(new CloudPullRequestError('github-rate-limited')),
    ).toEqual({
      ok: false,
      error: {
        kind: 'resource_exhausted',
        message: 'GitHub rate limited the request.',
        // The route's code, so a browser shows the route's copy (CAN-6093).
        details: { reason: 'cloud_refused', cloudCode: 'github-rate-limited' },
        retry: { kind: 'same_request' },
      },
    });
    const retryAt = new Date(Date.now() + 60_000);
    expect(
      await answer(
        new CloudPullRequestError('github-rate-limited', { retryAt }),
      ),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'resource_exhausted',
        // And the route's reset, which pauses the panel's refreshes.
        details: {
          reason: 'cloud_refused',
          cloudCode: 'github-rate-limited',
          retryAt: retryAt.toISOString(),
        },
        retry: { kind: 'same_request', delayMs: expect.any(Number) },
      },
    });
    expect(
      await answer(new CloudPullRequestError('github-needs-reauth')),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.pullRequest.notAuthenticated',
        details: { reason: 'cloud_refused', cloudCode: 'github-needs-reauth' },
      },
    });
  });

  it('answers revision 2, with what the panel shows, only to a caller that asks', async () => {
    const status = {
      number: 12,
      url: 'https://github.com/acme/app/pull/12',
      state: 'open',
      baseRefName: 'release',
      title: 'Add login',
      checkStatus: 'failing',
      checkDetails: [
        {
          name: 'build',
          status: 'failure',
          detailsUrl: 'https://ci/build',
          executionState: 'timed_out',
        },
        { name: 'deploy', status: 'success', detailsUrl: null },
      ],
      reviewStatus: 'pending',
      labels: [{ name: 'bug', color: 'd73a4a', description: null }],
      hasConflicts: false,
      commentCount: 5,
      updatedAt: UPDATED,
      mergeReady: false,
    } satisfies RemoteControlPullRequestRepoStatus;
    const answered = {
      ...view([
        {
          ...open,
          repoId: '__workspace_root__',
          repoName: 'app',
          status,
          canMerge: false,
          mergeBlockedReason: 'checks_failing',
        },
        {
          repoId: 'web',
          repoName: 'web',
          status: null,
          prLookupAvailable: false,
          baseBranch: 'main',
          headBranch: 'feature/login',
          canCreate: false,
          createBlockedReason: 'pr_status_unavailable',
          canMerge: false,
          mergeBlockedReason: 'not_ready',
          mergeWarning: false,
        },
      ]),
      git: {
        branch: null,
        headSha: HEAD,
        upstream: 'origin/feature/login',
        ahead: 0,
        behind: 0,
        dirty: false,
        commitsAheadOfBase: null,
      },
    };
    const d = () =>
      deps(github(), {
        resolveTarget: jest.fn().mockResolvedValue(MULTI),
        refresh: jest.fn().mockResolvedValue(answered),
      });

    const first = await refreshWebCorePullRequests(
      SESSION,
      { scope: SCOPE },
      d(),
    );
    const second = await refreshWebCorePullRequests(
      SESSION,
      { scope: SCOPE, revision: 2 },
      d(),
    );

    // Revision 1 output, exactly, without the param.
    expect(Object.keys(first)).toEqual(['repositories', 'refreshedAt']);
    expect(first.repositories[0]).not.toHaveProperty('repoId');
    expect(first.repositories[0]?.pullRequest).not.toHaveProperty('labels');
    expect(CorePullRequestRefreshResultSchema.parse(second)).toMatchObject({
      checkout: { branch: null, upstream: 'origin/feature/login' },
      repositories: [
        {
          repositoryId: REPOSITORY_ID,
          repoId: '__workspace_root__',
          pullRequest: {
            baseBranch: 'release',
            labels: [{ name: 'bug', color: 'd73a4a', description: null }],
            commentCount: 5,
            updatedAt: UPDATED,
            checks: [
              {
                name: 'build',
                status: 'failure',
                url: 'https://ci/build',
                executionState: 'timed_out',
              },
              { name: 'deploy', status: 'success', url: null },
            ],
          },
        },
        { repoId: 'web', available: false, pullRequest: null },
      ],
    });
    expect(second.repositories[0]?.pullRequest?.checks[1]).not.toHaveProperty(
      'executionState',
    );
    // Without its additions, revision 2 is revision 1's output exactly.
    const { checkout: _checkout, ...rest } = second;
    expect({
      ...rest,
      repositories: rest.repositories.map(({ repoId: _repoId, ...row }) => {
        if (row.pullRequest === null) return row;
        const {
          baseBranch: _baseBranch,
          labels: _labels,
          commentCount: _commentCount,
          updatedAt: _updatedAt,
          ...pullRequest
        } = row.pullRequest;
        return {
          ...row,
          pullRequest: {
            ...pullRequest,
            checks: pullRequest.checks.map(
              ({ executionState: _executionState, ...check }) => check,
            ),
          },
        };
      }),
    }).toEqual(first);
  });
});

describe('core.pullRequest.alignBase', () => {
  const ALIGN = {
    repositoryId: REPOSITORY_ID,
    expectedPrNumber: 12,
    baseBranch: 'main',
    ...KEY,
  };
  const REFRESHED = '2026-11-04T10:05:00.000Z';
  const VIEW: CloudPullRequestView = {
    status: { worktreeLocalId: WORKTREE },
    git: null,
    actions: {
      busy: false,
      repos: [
        {
          repoId: REPOSITORY,
          repoName: 'app',
          status: null,
          prLookupAvailable: true,
          baseBranch: 'main',
          headBranch: 'feature/login',
          canCreate: false,
          createBlockedReason: 'no_changes',
          canMerge: false,
          mergeBlockedReason: 'no_pr',
          mergeWarning: false,
        },
      ],
    },
    refreshedAt: REFRESHED,
  };

  /** The panel's own Align base after the fetch, over GitHub and Core fakes. */
  function panel(gh: GitHub) {
    const merge = {
      openGitHub: jest.fn().mockResolvedValue(gh.client),
      refresh: jest.fn().mockResolvedValue(VIEW),
      fetchBase: jest.fn(),
      readBase: jest.fn().mockResolvedValue(undefined),
      updateWorktreeBase: jest.fn().mockResolvedValue(undefined),
    } satisfies CloudPullRequestMergeDeps;
    const d = deps(gh, {
      alignBase: (target, adoption) =>
        adoptCloudWorktreeBase(target, adoption, merge),
    });
    return { merge, d };
  }

  it("records the pull request's base after the caller's fetch, keyed, and answers the worktree refreshed", async () => {
    const gh = github();
    const { merge, d } = panel(gh);

    const result = await alignWebCorePullRequestBase(SESSION, ALIGN, d);

    expect(CorePullRequestAlignBaseResultSchema.parse(result)).toEqual({
      refresh: {
        // As core.pullRequest.refresh revision 2 answers it.
        repositories: [
          {
            repositoryId: REPOSITORY_ID,
            repoId: REPOSITORY,
            repoName: 'app',
            available: true,
            pullRequestId: null,
            pullRequest: null,
            baseBranch: 'main',
            headBranch: 'feature/login',
            headSha: null,
            prHeadSha: null,
            dirty: false,
            ahead: null,
            behind: null,
            published: false,
            commitsAheadOfBase: null,
            canCreate: false,
            createBlockedReason: 'no_changes',
            canMerge: false,
            mergeBlockedReason: 'no_pr',
            mergeWarning: false,
          },
        ],
        refreshedAt: REFRESHED,
        checkout: null,
      },
    });
    // Every repository, so the refresh is the whole worktree's, as the route's.
    expect(d.resolveTarget).toHaveBeenCalledWith(7, WORKTREE, {
      repoId: REPOSITORY,
      everyRepository: true,
    });
    expect(d.withIdempotency).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ name: 'core.pullRequest.alignBase' }),
      'key-1',
      ALIGN,
      expect.any(Function),
    );
    // The caller fetched: the panel's own fetch never runs here.
    expect(merge.fetchBase).not.toHaveBeenCalled();
    expect(gh.gets).toEqual(['/repos/acme/app/pulls/12']);
    expect(merge.readBase).toHaveBeenCalledWith(TARGET, 'main');
    expect(merge.updateWorktreeBase).toHaveBeenCalledWith(TARGET, 'main');
    expect(merge.refresh).toHaveBeenCalledWith({
      ...TARGET,
      repository: { ...TARGET.repository, baseBranch: 'main' },
    });
    expect(gh.writes).toEqual([]);
  });

  it('refuses a pull request whose base moved, or that closed, by the fetch, recording nothing', async () => {
    for (const pull of [
      { base: { ref: 'develop', sha: BASE } },
      { state: 'closed' },
    ]) {
      const { merge, d } = panel(github({ pull }));

      expect(
        await outcome(alignWebCorePullRequestBase(SESSION, ALIGN, d)),
      ).toEqual({
        ok: false,
        error: {
          kind: 'conflict',
          code: 'core.pullRequest.alignBase.baseMismatch',
          message: 'The pull request is not open on the expected base.',
          // The route's code, so the panel shows the route's copy.
          details: { reason: 'cloud_refused', cloudCode: 'stale-state' },
          retry: { kind: 'after_refresh', resource: 'core.pullRequest.get' },
        },
      });
      expect(merge.readBase).not.toHaveBeenCalled();
      expect(merge.updateWorktreeBase).not.toHaveBeenCalled();
      expect(merge.refresh).not.toHaveBeenCalled();
    }
  });

  it("records nothing past the caller's deadline, which the reads can outlast, for a keyed retry", async () => {
    const { merge, d } = panel(github());

    expect(
      await outcome(
        alignWebCorePullRequestBase(
          SESSION,
          {
            ...ALIGN,
            _meta: {
              idempotencyKey: 'key-1',
              deadlineAt: '2000-01-01T00:00:00Z',
            },
          },
          d,
        ),
      ),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'deadline_exceeded',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    // Checked right before the write, after the reads.
    expect(merge.readBase).toHaveBeenCalled();
    expect(merge.updateWorktreeBase).not.toHaveBeenCalled();
    expect(merge.refresh).not.toHaveBeenCalled();
  });

  it('answers a null refresh when the read after the recorded base failed', async () => {
    const { merge, d } = panel(github());
    merge.refresh.mockRejectedValue(
      new CloudPullRequestError('github-unavailable'),
    );

    expect(await alignWebCorePullRequestBase(SESSION, ALIGN, d)).toEqual({
      refresh: null,
    });
    expect(merge.updateWorktreeBase).toHaveBeenCalledWith(TARGET, 'main');
  });

  it("refuses another user's repository, or one it did not mint, before GitHub and the idempotency store", async () => {
    const { merge, d } = panel(github());
    d.resolveTarget.mockRejectedValue(new CloudPullRequestError('not-found'));

    expect(
      await outcome(alignWebCorePullRequestBase(SESSION, ALIGN, d)),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.pullRequest.repositoryUnavailable',
      },
    });
    expect(
      await outcome(
        alignWebCorePullRequestBase(
          SESSION,
          { ...ALIGN, repositoryId: 'repo-1' },
          d,
        ),
      ),
    ).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument', code: 'core.pullRequest.invalidId' },
    });
    expect(d.withIdempotency).not.toHaveBeenCalled();
    expect(merge.openGitHub).not.toHaveBeenCalled();
  });

  it('retries a transient GitHub failure with the same key', async () => {
    const { d } = panel(github({ fail: new GitHubApiError('down', 502) }));

    expect(
      await outcome(alignWebCorePullRequestBase(SESSION, ALIGN, d)),
    ).toMatchObject({
      ok: false,
      error: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
  });

  it('requires the keyed _meta the wire carries', async () => {
    const { handle } =
      WEB_CORE_PULL_REQUEST_OPERATIONS['core.pullRequest.alignBase'];
    expect(
      await outcome(
        handle({ session: SESSION, params: { ...ALIGN, _meta: {} } }),
      ),
    ).toMatchObject({ error: { kind: 'invalid_argument' } });
  });
});
