import { z } from 'zod';
import { GitHubApiError } from './app-client';
import { isGitHubOwnerLogin, isGitHubRepositoryName } from './repository-url';
import type { GitHubUserClient } from './user-client';

const FULL_SHA = /^[0-9a-f]{40}$/;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

export interface GitHubRepositoryRef {
  readonly owner: string;
  readonly repo: string;
}

export interface GitHubPullLabel {
  readonly name: string;
  readonly color: string;
  readonly description: string | null;
}

export interface GitHubPull {
  readonly additions?: number;
  readonly deletions?: number;
  readonly number: number;
  readonly url: string;
  readonly state: 'open' | 'closed';
  readonly draft: boolean;
  readonly merged: boolean;
  readonly createdAt: string;
  readonly mergedAt: string | null;
  readonly updatedAt: string;
  readonly title: string;
  readonly body: string;
  readonly commentCount: number;
  readonly conversationCommentCount: number;
  readonly labels: readonly GitHubPullLabel[];
  readonly headRef: string;
  readonly headSha: string;
  readonly headRepositoryId: string | null;
  readonly baseRef: string;
  readonly baseSha: string | null;
  readonly mergeable: boolean | null | undefined;
  readonly mergeableState: string | undefined;
}

export interface GitHubCheckRun {
  readonly name: string;
  readonly headSha: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly detailsUrl: string | null;
  readonly nodeId: string | null;
  readonly completedAt: string | null;
  readonly appId: number | null;
}

export interface GitHubCommitStatus {
  readonly context: string;
  readonly state: string;
  readonly targetUrl: string | null;
  readonly nodeId: string | null;
  readonly createdAt: string | null;
}

export interface GitHubCombinedStatus {
  readonly sha: string;
  readonly state: string;
  readonly statuses: readonly GitHubCommitStatus[];
  readonly complete: boolean;
}

export interface GitHubList<T> {
  readonly items: readonly T[];
  readonly complete: boolean;
}

export interface GitHubReview {
  readonly login: string | null;
  readonly state: string;
}

const pullSchema = z.object({
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  number: z.number().int().positive(),
  html_url: z.string().url(),
  state: z.enum(['open', 'closed']),
  draft: z.boolean().optional(),
  merged_at: z.string().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  title: z.string(),
  body: z.string().nullable().optional(),
  comments: z.number().int().nonnegative().optional(),
  review_comments: z.number().int().nonnegative().optional(),
  labels: z
    .array(
      z.object({
        name: z.string(),
        color: z.string().nullable().optional(),
        description: z.string().nullable().optional(),
      }),
    )
    .optional(),
  head: z.object({
    ref: z.string(),
    sha: z.string().regex(FULL_SHA),
    repo: z.object({ id: z.number().int() }).nullable(),
  }),
  base: z.object({ ref: z.string(), sha: z.string().optional() }),
  mergeable: z.boolean().nullable().optional(),
  mergeable_state: z.string().optional(),
});

const checkRunsSchema = z.object({
  total_count: z.number().int().nonnegative().optional(),
  check_runs: z.array(
    z.object({
      name: z.string(),
      head_sha: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      html_url: z.string().nullable().optional(),
      details_url: z.string().nullable().optional(),
      node_id: z.string().optional(),
      completed_at: z.string().nullable().optional(),
      app: z.object({ id: z.number().int() }).nullable().optional(),
    }),
  ),
});

const combinedStatusSchema = z.object({
  sha: z.string(),
  state: z.string(),
  total_count: z.number().int().nonnegative().optional(),
  statuses: z.array(
    z.object({
      context: z.string(),
      state: z.string(),
      target_url: z.string().nullable().optional(),
      node_id: z.string().optional(),
      created_at: z.string().optional(),
    }),
  ),
});

const reviewsSchema = z.array(
  z.object({
    user: z.object({ login: z.string() }).nullable().optional(),
    state: z.string(),
  }),
);

function invalid(what: string): GitHubApiError {
  return new GitHubApiError(
    `GitHub ${what} response is unreadable`,
    200,
    false,
    'invalid-response',
  );
}

function parseWith<T>(schema: z.ZodType<T>, what: string) {
  return (body: unknown): T => {
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw invalid(what);
    return parsed.data;
  };
}

function toPull(raw: z.infer<typeof pullSchema>): GitHubPull {
  return {
    number: raw.number,
    additions: raw.additions,
    deletions: raw.deletions,
    url: raw.html_url,
    state: raw.state,
    draft: raw.draft === true,
    merged: raw.merged_at !== null && raw.merged_at !== undefined,
    createdAt: raw.created_at,
    mergedAt: raw.merged_at ?? null,
    updatedAt: raw.updated_at,
    title: raw.title,
    body: raw.body ?? '',
    commentCount: (raw.comments ?? 0) + (raw.review_comments ?? 0),
    conversationCommentCount: raw.comments ?? 0,
    labels: (raw.labels ?? []).map((label) => ({
      name: label.name,
      color: label.color ?? '',
      description: label.description ?? null,
    })),
    headRef: raw.head.ref,
    headSha: raw.head.sha,
    headRepositoryId: raw.head.repo === null ? null : String(raw.head.repo.id),
    baseRef: raw.base.ref,
    baseSha: raw.base.sha ?? null,
    mergeable: raw.mergeable,
    mergeableState: raw.mergeable_state,
  };
}

function repoPath(ref: GitHubRepositoryRef): string {
  if (!isGitHubOwnerLogin(ref.owner) || !isGitHubRepositoryName(ref.repo)) {
    throw new TypeError('Invalid GitHub repository name');
  }
  return `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`;
}

function assertSha(sha: string): void {
  if (!FULL_SHA.test(sha)) throw new TypeError('Expected a full commit SHA');
}

function assertNumber(number: number): void {
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new TypeError('Invalid pull request number');
  }
}

export async function listPullRequestsForHead(
  client: GitHubUserClient,
  ref: GitHubRepositoryRef & {
    readonly branch: string;
    readonly state: 'open' | 'closed' | 'all';
  },
): Promise<readonly GitHubPull[]> {
  const query = new URLSearchParams({
    head: `${ref.owner}:${ref.branch}`,
    state: ref.state,
    sort: 'created',
    direction: 'desc',
    per_page: ref.state === 'open' ? '100' : '10',
  });
  const raw = await client.get(
    `${repoPath(ref)}/pulls?${query.toString()}`,
    parseWith(z.array(pullSchema), 'pull request list'),
  );
  return raw.map(toPull);
}

export async function getPullRequest(
  client: GitHubUserClient,
  ref: GitHubRepositoryRef & { readonly number: number },
): Promise<GitHubPull> {
  assertNumber(ref.number);
  return toPull(
    await client.get(
      `${repoPath(ref)}/pulls/${ref.number}`,
      parseWith(pullSchema, 'pull request'),
    ),
  );
}

function pageQuery(page: number): string {
  return `per_page=${PAGE_SIZE}&page=${page}`;
}

export async function listCheckRuns(
  client: GitHubUserClient,
  ref: GitHubRepositoryRef & { readonly sha: string },
): Promise<GitHubList<GitHubCheckRun>> {
  assertSha(ref.sha);
  const runs: GitHubCheckRun[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const raw = await client.get(
      `${repoPath(ref)}/commits/${ref.sha}/check-runs?${pageQuery(page)}`,
      parseWith(checkRunsSchema, 'check runs'),
    );
    for (const run of raw.check_runs) {
      runs.push({
        name: run.name,
        headSha: run.head_sha,
        status: run.status,
        conclusion: run.conclusion,
        detailsUrl: run.details_url ?? run.html_url ?? null,
        nodeId: run.node_id ?? null,
        completedAt: run.completed_at ?? null,
        appId: run.app?.id ?? null,
      });
    }
    if (
      raw.check_runs.length < PAGE_SIZE ||
      runs.length >= (raw.total_count ?? Number.POSITIVE_INFINITY)
    ) {
      return { items: runs, complete: true };
    }
  }
  return { items: runs, complete: false };
}

export async function getCombinedStatus(
  client: GitHubUserClient,
  ref: GitHubRepositoryRef & { readonly sha: string },
): Promise<GitHubCombinedStatus> {
  assertSha(ref.sha);
  const statuses: GitHubCommitStatus[] = [];
  let first: z.infer<typeof combinedStatusSchema> | null = null;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const raw = await client.get(
      `${repoPath(ref)}/commits/${ref.sha}/status?${pageQuery(page)}`,
      parseWith(combinedStatusSchema, 'commit status'),
    );
    first ??= raw;
    for (const status of raw.statuses) {
      statuses.push({
        context: status.context,
        state: status.state,
        targetUrl: status.target_url ?? null,
        nodeId: status.node_id ?? null,
        createdAt: status.created_at ?? null,
      });
    }
    if (
      raw.statuses.length < PAGE_SIZE ||
      statuses.length >= (raw.total_count ?? Number.POSITIVE_INFINITY)
    ) {
      return { sha: raw.sha, state: first.state, statuses, complete: true };
    }
  }
  return {
    sha: first?.sha ?? ref.sha,
    state: first?.state ?? 'pending',
    statuses,
    complete: false,
  };
}

export async function listReviews(
  client: GitHubUserClient,
  ref: GitHubRepositoryRef & { readonly number: number },
): Promise<GitHubList<GitHubReview>> {
  assertNumber(ref.number);
  const reviews: GitHubReview[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const raw = await client.get(
      `${repoPath(ref)}/pulls/${ref.number}/reviews?${pageQuery(page)}`,
      parseWith(reviewsSchema, 'reviews'),
    );
    for (const review of raw) {
      reviews.push({ login: review.user?.login ?? null, state: review.state });
    }
    if (raw.length < PAGE_SIZE) return { items: reviews, complete: true };
  }
  return { items: reviews, complete: false };
}

const repositorySchema = z.object({
  id: z.number().int().positive(),
  permissions: z.object({ push: z.boolean().optional() }).optional(),
});

export interface GitHubRepositoryAccess {
  readonly id: string;
  readonly canPush: boolean;
}

export async function getRepositoryAccess(
  client: GitHubUserClient,
  ref: GitHubRepositoryRef,
): Promise<GitHubRepositoryAccess | null> {
  try {
    const raw = await client.get(
      repoPath(ref),
      parseWith(repositorySchema, 'repository'),
    );
    return { id: String(raw.id), canPush: raw.permissions?.push === true };
  } catch (error) {
    if (
      error instanceof GitHubApiError &&
      (error.kind === 'not-found' ||
        (error.status >= 300 && error.status < 400))
    ) {
      return null;
    }
    throw error;
  }
}

const reviewThreadsSchema = z.object({
  data: z.object({
    repository: z
      .object({
        pullRequest: z
          .object({
            reviewDecision: z
              .enum(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'])
              .nullable()
              .optional()
              .catch(null),
            reviewThreads: z.object({
              totalCount: z.number().int().nonnegative(),
              nodes: z.array(z.object({ isResolved: z.boolean() }).nullable()),
              pageInfo: z
                .object({
                  hasNextPage: z.boolean(),
                  endCursor: z.string().nullable(),
                })
                .optional(),
            }),
          })
          .nullable(),
      })
      .nullable(),
  }),
});

const REVIEW_THREADS_QUERY =
  'query ReviewThreads($owner: String!, $repo: String!, $number: Int!, $after: String) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { reviewDecision reviewThreads(first: 100, after: $after) { totalCount nodes { isResolved } pageInfo { hasNextPage endCursor } } } } }';

export interface GitHubReviewSummary {
  readonly decision:
    | 'APPROVED'
    | 'CHANGES_REQUESTED'
    | 'REVIEW_REQUIRED'
    | null;
  readonly threadCount: number;
  readonly unresolvedThreadCount: number | null;
}

export async function readReviewSummary(
  client: GitHubUserClient,
  ref: GitHubRepositoryRef & { readonly number: number },
  { maxPages = 1 }: { readonly maxPages?: number } = {},
): Promise<GitHubReviewSummary> {
  assertNumber(ref.number);
  repoPath(ref);
  let after: string | null = null;
  let read = 0;
  let unresolved = 0;
  for (let page = 0; ; page += 1) {
    const raw: z.infer<typeof reviewThreadsSchema> = await client.send(
      'POST',
      '/graphql',
      {
        query: REVIEW_THREADS_QUERY,
        variables: {
          owner: ref.owner,
          repo: ref.repo,
          number: ref.number,
          after,
        },
      },
      parseWith(reviewThreadsSchema, 'review threads'),
    );
    const pull = raw.data.repository?.pullRequest;
    if (pull === null || pull === undefined) throw invalid('review threads');
    const threads = pull.reviewThreads;
    read += threads.nodes.length;
    unresolved += threads.nodes.filter(
      (node) => node !== null && !node.isResolved,
    ).length;
    const next: string | null =
      threads.pageInfo?.hasNextPage === true
        ? (threads.pageInfo.endCursor ?? null)
        : null;
    if (next === null || page + 1 >= maxPages)
      return {
        decision: pull.reviewDecision ?? null,
        threadCount: threads.totalCount,
        unresolvedThreadCount: threads.totalCount > read ? null : unresolved,
      };
    after = next;
  }
}

export async function countUnresolvedReviewThreads(
  client: GitHubUserClient,
  ref: GitHubRepositoryRef & { readonly number: number },
): Promise<number | null> {
  return (await readReviewSummary(client, ref)).unresolvedThreadCount;
}

export async function createPullRequest(
  client: GitHubUserClient,
  ref: GitHubRepositoryRef & {
    readonly head: string;
    readonly base: string;
    readonly title: string;
    readonly body: string;
  },
): Promise<GitHubPull> {
  return toPull(
    await client.send(
      'POST',
      `${repoPath(ref)}/pulls`,
      {
        head: ref.head,
        base: ref.base,
        title: ref.title,
        body: ref.body,
        maintainer_can_modify: true,
      },
      parseWith(pullSchema, 'pull request'),
    ),
  );
}

const branchSchema = z.object({
  commit: z.object({ sha: z.string().regex(FULL_SHA) }),
});

export async function getBranchHead(
  client: GitHubUserClient,
  ref: GitHubRepositoryRef & { readonly branch: string },
): Promise<string | null> {
  try {
    const raw = await client.get(
      `${repoPath(ref)}/branches/${encodeURIComponent(ref.branch)}`,
      parseWith(branchSchema, 'branch'),
    );
    return raw.commit.sha;
  } catch (error) {
    if (error instanceof GitHubApiError && error.kind === 'not-found') {
      return null;
    }
    throw error;
  }
}

const compareSchema = z.object({
  status: z.string(),
  ahead_by: z.number().int().min(0),
});

export async function getBranchCommitsAhead(
  client: GitHubUserClient,
  ref: GitHubRepositoryRef & { readonly branch: string; readonly sha: string },
): Promise<number> {
  try {
    const raw = await client.get(
      `${repoPath(ref)}/compare/${ref.sha}...${encodeURIComponent(ref.branch)}?per_page=1`,
      parseWith(compareSchema, 'compare'),
    );
    return raw.status === 'ahead' ? raw.ahead_by : 0;
  } catch (error) {
    if (error instanceof GitHubApiError && error.kind === 'not-found') {
      return 0;
    }
    throw error;
  }
}

const checkContextSchema = z.union([
  z.object({
    __typename: z.literal('CheckRun'),
    name: z.string(),
    status: z.string(),
    conclusion: z.string().nullable(),
  }),
  z.object({
    __typename: z.literal('StatusContext'),
    context: z.string(),
    state: z.string(),
  }),
  z.object({ __typename: z.string() }).transform(() => null),
]);

const pullRequestStatusSchema = z.object({
  data: z
    .object({
      repository: z
        .object({
          pullRequest: z
            .object({
              url: z.string().url(),
              title: z.string(),
              state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
              merged: z.boolean(),
              isDraft: z.boolean(),
              headRefName: z.string(),
              baseRefName: z.string(),
              headRefOid: z.string().regex(FULL_SHA),
              headRepository: z
                .object({ nameWithOwner: z.string() })
                .nullable(),
              mergeable: z
                .enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN'])
                .catch('UNKNOWN'),
              reviewDecision: z
                .enum(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'])
                .nullable()
                .catch(null),
              mergeQueueEntry: z
                .object({ position: z.number().int().nullable() })
                .nullable()
                .optional(),
              commits: z
                .object({
                  nodes: z.array(
                    z
                      .object({
                        commit: z.object({
                          statusCheckRollup: z
                            .object({
                              state: z.string().nullable(),
                              contexts: z.object({
                                totalCount: z.number().int().nonnegative(),
                                nodes: z.array(checkContextSchema.nullable()),
                              }),
                            })
                            .nullable(),
                        }),
                      })
                      .nullable(),
                  ),
                })
                .nullable()
                .optional(),
            })
            .nullable(),
        })
        .nullable(),
    })
    .nullable()
    .optional(),
  errors: z
    .array(
      z.object({
        type: z.string().optional(),
        path: z.array(z.union([z.string(), z.number()])).optional(),
      }),
    )
    .optional(),
});

const PULL_REQUEST_STATUS_QUERY =
  'query PullRequestStatus($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { url title state merged isDraft headRefName baseRefName headRefOid headRepository { nameWithOwner } mergeable reviewDecision mergeQueueEntry { position } commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { totalCount nodes { __typename ... on CheckRun { name status conclusion } ... on StatusContext { context state } } } } } } } } } }';

export type GitHubCheckContext =
  | {
      readonly kind: 'check-run';
      readonly name: string;
      readonly status: string;
      readonly conclusion: string | null;
    }
  | {
      readonly kind: 'status';
      readonly name: string;
      readonly state: string;
    };

export interface GitHubPullRequestStatusRead {
  readonly url: string;
  readonly title: string;
  readonly state: 'OPEN' | 'CLOSED' | 'MERGED';
  readonly isDraft: boolean;
  readonly headRefName: string;
  readonly baseRefName: string;
  readonly headRefOid: string;
  readonly headRepository: string | null;
  readonly mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  readonly reviewDecision:
    | 'APPROVED'
    | 'CHANGES_REQUESTED'
    | 'REVIEW_REQUIRED'
    | null;
  readonly mergeQueuePosition: number | null;
  readonly inMergeQueue: boolean;
  readonly checks:
    | 'withheld'
    | {
        readonly state: string | null;
        readonly totalCount: number;
        readonly contexts: readonly GitHubCheckContext[];
      }
    | null;
}

function isChecksPath(path: readonly (string | number)[] | undefined): boolean {
  return (
    path !== undefined &&
    path[0] === 'repository' &&
    path[1] === 'pullRequest' &&
    path[2] === 'commits'
  );
}

export async function readPullRequestStatus(
  client: GitHubUserClient,
  ref: GitHubRepositoryRef & { readonly number: number },
): Promise<GitHubPullRequestStatusRead | null> {
  assertNumber(ref.number);
  repoPath(ref);
  const raw = await client.send(
    'POST',
    '/graphql',
    {
      query: PULL_REQUEST_STATUS_QUERY,
      variables: { owner: ref.owner, repo: ref.repo, number: ref.number },
    },
    parseWith(pullRequestStatusSchema, 'pull request status'),
  );
  const errors = raw.errors ?? [];
  if (errors.some((error) => error.type === 'RATE_LIMITED')) {
    throw new GitHubApiError('GitHub GraphQL rate limit', 200, true);
  }
  const others = errors.filter((error) => !isChecksPath(error.path));
  if (others.some((error) => error.type === 'FORBIDDEN')) {
    throw new GitHubApiError('GitHub refused the pull request', 403);
  }
  const pull = raw.data?.repository?.pullRequest ?? null;
  if (pull === null) {
    if (
      others.length > 0 &&
      others.every((error) => error.type === 'NOT_FOUND')
    )
      return null;
    throw invalid('pull request status');
  }
  if (others.length > 0) throw invalid('pull request status');
  const checksWithheld = errors.length > others.length;
  const head = pull.commits?.nodes.at(-1)?.commit ?? null;
  const rollup = head?.statusCheckRollup ?? null;
  return {
    url: pull.url,
    title: pull.title,
    state: pull.merged ? 'MERGED' : pull.state,
    isDraft: pull.isDraft,
    headRefName: pull.headRefName,
    baseRefName: pull.baseRefName,
    headRefOid: pull.headRefOid,
    headRepository: pull.headRepository?.nameWithOwner ?? null,
    mergeable: pull.mergeable,
    reviewDecision: pull.reviewDecision,
    inMergeQueue:
      pull.mergeQueueEntry !== null && pull.mergeQueueEntry !== undefined,
    mergeQueuePosition: pull.mergeQueueEntry?.position ?? null,
    checks: checksWithheld
      ? 'withheld'
      : rollup === null
        ? null
        : {
            state: rollup.state,
            totalCount: rollup.contexts.totalCount,
            contexts: rollup.contexts.nodes.flatMap(
              (node): GitHubCheckContext[] => {
                if (node === null) return [];
                if (node.__typename === 'CheckRun')
                  return [
                    {
                      kind: 'check-run',
                      name: node.name,
                      status: node.status,
                      conclusion: node.conclusion,
                    },
                  ];
                if (node.__typename === 'StatusContext')
                  return [
                    { kind: 'status', name: node.context, state: node.state },
                  ];
                return [];
              },
            ),
          },
  };
}
