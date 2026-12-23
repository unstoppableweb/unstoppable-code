// ---------------------------------------------------------------------------
// Pull request REST calls with a user token (REG-3025). Server-only.
//
// Thin, validated wrappers over `GitHubUserClient`: each builds one path from
// validated names, parses GitHub's JSON with a schema that keeps only the
// fields Canopy reads, and throws `GitHubApiError` kind `invalid-response` for
// a malformed body. Product policy (which PR counts, what is ready to merge)
// lives in `lib/cloud/cloud-pull-requests.ts`.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import { GitHubApiError } from './app-client';
import { isGitHubOwnerLogin, isGitHubRepositoryName } from './repository-url';
import type { GitHubUserClient } from './user-client';

const FULL_SHA = /^[0-9a-f]{40}$/;
/** GitHub's largest page for these lists. */
const PAGE_SIZE = 100;
/** Pages read before a list is reported incomplete (1,000 items). */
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
  /** Issue comments plus review comments. */
  readonly commentCount: number;
  /** Issue (conversation) comments only. */
  readonly conversationCommentCount: number;
  readonly labels: readonly GitHubPullLabel[];
  readonly headRef: string;
  readonly headSha: string;
  /** GitHub's numeric id of the head repository; null when it was deleted. */
  readonly headRepositoryId: string | null;
  readonly baseRef: string;
  /** The base branch commit GitHub reports for the pull request. */
  readonly baseSha: string | null;
  /** Only on a single-PR read; `null` while GitHub computes it. */
  readonly mergeable: boolean | null | undefined;
  readonly mergeableState: string | undefined;
}

export interface GitHubCheckRun {
  readonly name: string;
  readonly headSha: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly detailsUrl: string | null;
  /** GitHub's opaque node id. */
  readonly nodeId: string | null;
  readonly completedAt: string | null;
  /** The GitHub App that runs it: one name can be two apps' checks. */
  readonly appId: number | null;
}

export interface GitHubCommitStatus {
  readonly context: string;
  readonly state: string;
  readonly targetUrl: string | null;
  /** GitHub's opaque node id. */
  readonly nodeId: string | null;
  readonly createdAt: string | null;
}

export interface GitHubCombinedStatus {
  readonly sha: string;
  /** GitHub's combined state over every status of the commit. */
  readonly state: string;
  readonly statuses: readonly GitHubCommitStatus[];
  /** False when GitHub reports more statuses than were read. */
  readonly complete: boolean;
}

/** A list read page by page; `complete` is false when pages were left. */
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

/**
 * Pull requests whose head is `owner:branch`, newest first: the open ones
 * (a head has few; up to 100), or the newest ten closed or of any state.
 */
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

/** One pull request, with GitHub's mergeability fields. */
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

/** Check runs of exactly one commit, every page up to 1,000 runs. */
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

/** Legacy commit statuses of exactly one commit, up to 1,000. */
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

/** Submitted reviews of a pull request, oldest first, up to 1,000. */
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
  /** GitHub's numeric id of the repository now at the name. */
  readonly id: string;
  /**
   * Whether the token's user may push. A repository read is not push
   * authorization, so a body without permissions reads as no push.
   */
  readonly canPush: boolean;
}

/**
 * The repository now at `owner/repo` and the user's push permission on it, or
 * null when no repository answers there (deleted, hidden, or renamed away: a
 * redirect is never followed).
 */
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
              // A decision GitHub adds later reads as none rather than
              // failing the panel's thread count.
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
  /** GitHub's decision; null when the repository requires none. */
  readonly decision:
    | 'APPROVED'
    | 'CHANGES_REQUESTED'
    | 'REVIEW_REQUIRED'
    | null;
  readonly threadCount: number;
  /** Null when there are more threads than the pages read. */
  readonly unresolvedThreadCount: number | null;
}

/**
 * The review decision and review threads of a pull request, through GraphQL
 * (REST has neither), reading up to `maxPages` pages of 100 threads.
 */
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

/**
 * Unresolved review threads of a pull request, from one page. `null` when it
 * has more threads than that page reads, so the count is unknown. The shared
 * query's decision is for the web core's projection; the panel ignores it.
 */
export async function countUnresolvedReviewThreads(
  client: GitHubUserClient,
  ref: GitHubRepositoryRef & { readonly number: number },
): Promise<number | null> {
  return (await readReviewSummary(client, ref)).unresolvedThreadCount;
}

/** Opens a same-repository pull request. */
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

/** The SHA a branch points at on GitHub, or null when it does not exist. */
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

/**
 * How many commits `branch` on GitHub has past commit `sha` (CAN-6508): its
 * compare's `ahead_by` when `branch` is strictly ahead, else 0 (identical,
 * behind or diverged), and 0 when GitHub has no such commit or branch.
 */
export async function getBranchCommitsAhead(
  client: GitHubUserClient,
  ref: GitHubRepositoryRef & { readonly branch: string; readonly sha: string },
): Promise<number> {
  try {
    const raw = await client.get(
      // One commit per page: only the counts are read.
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
  // A context type GitHub adds later is skipped rather than failing the read.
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
                // GitHub leaves it out when the checks are withheld.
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

/** GitHub's status of one pull request, as its GraphQL API reports it. */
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
  /** Null when the pull request is not in a merge queue. */
  readonly mergeQueuePosition: number | null;
  readonly inMergeQueue: boolean;
  /**
   * The head commit's check rollup: its state, its first 100 contexts and
   * their total. Null when the commit has none; `withheld` when GitHub
   * refused the checks to the credential.
   */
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

/**
 * One pull request's status through GraphQL, in one request: lifecycle,
 * branches, mergeability, review decision, merge queue entry and the head
 * commit's checks. Null when GitHub reports no such repository or pull
 * request, which is also how it answers one the token cannot see.
 */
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
  // Errors confined to the head commit's checks only withhold the checks.
  const others = errors.filter((error) => !isChecksPath(error.path));
  if (others.some((error) => error.type === 'FORBIDDEN')) {
    throw new GitHubApiError('GitHub refused the pull request', 403);
  }
  const pull = raw.data?.repository?.pullRequest ?? null;
  if (pull === null) {
    // Only GitHub's own NOT_FOUND is "no such pull request"; an answer
    // without data or errors is unreadable, never a cached absence.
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
