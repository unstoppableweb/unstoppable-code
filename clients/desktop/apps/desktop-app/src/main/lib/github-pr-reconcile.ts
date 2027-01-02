import { getGitHubClient } from './github-client';
import { parseGitHubRemote } from './github-pr';
import { getRemoteUrl, getCurrentBranch } from './git';
import { getWorktreeDir } from './paths';
import { logMainProcessWarn } from './main-process-logging';
import { readAllSidebarItems } from './sidebar-items';
import { listWorkspaceWorktreeRepoEntries } from './worktree-repo-entries';
import type {
  PrCheckStatusValue,
  PrReviewStatusValue,
  PrStateValue,
} from '@canopy/protocol/telemetry';
import type {
  PullRequestRecord,
  ReconcilableRepo,
} from '../services/pr-telemetry-reconciler';

const SEARCH_PAGE_SIZE = 100;

const SEARCH_RESULT_CEILING = 1000;

interface SearchGraphQlResponse {
  search: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: Array<{
      number?: number;
      title?: string;
      url?: string;
      createdAt?: string;
      updatedAt?: string;
      mergedAt?: string | null;
      closedAt?: string | null;
      state?: string;
      isDraft?: boolean;
      headRefName?: string;
      additions?: number;
      deletions?: number;
      changedFiles?: number;
      comments?: { totalCount?: number };
      reviewDecision?: string | null;
      commits?: {
        nodes?: Array<{
          commit?: { statusCheckRollup?: { state?: string } | null };
        } | null>;
      };
    } | null>;
  };
}

const VIEWER_PRS_QUERY = `
  query($q: String!, $cursor: String) {
    search(query: $q, type: ISSUE, first: ${SEARCH_PAGE_SIZE}, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        ... on PullRequest {
          number
          title
          url
          createdAt
          updatedAt
          mergedAt
          closedAt
          state
          isDraft
          headRefName
          additions
          deletions
          changedFiles
          comments { totalCount }
          reviewDecision
          commits(last: 1) {
            nodes { commit { statusCheckRollup { state } } }
          }
        }
      }
    }
  }
`;

export async function listReconcilableRepos(): Promise<ReconcilableRepo[]> {
  const { items } = await readAllSidebarItems().catch(() => ({
    items: [] as Awaited<ReturnType<typeof readAllSidebarItems>>['items'],
  }));
  const repos: ReconcilableRepo[] = [];

  for (const entry of items) {
    if (entry.type === 'cowork') {
      continue;
    }

    const byRemote = new Map<
      string,
      {
        owner: string;
        repo: string;
        ownedPrNumbers: Set<number>;
        unresolvedLiveBranches: Set<string>;
        liveBranches: Set<string>;
      }
    >();

    for (const worktree of entry.worktrees) {
      const worktreePath = getWorktreeDir(entry.id, worktree.uuid);
      const repoPaths =
        entry.type === 'multi-repo'
          ? (
              await listWorkspaceWorktreeRepoEntries(
                entry.id,
                worktreePath,
              ).catch(() => [])
            ).map((repoEntry) => ({
              path: repoEntry.repoPath,
              repoId: repoEntry.repoId,
            }))
          : [{ path: worktreePath, repoId: undefined }];

      for (const { path: repoPath, repoId } of repoPaths) {
        const remoteUrl = await getRemoteUrl(repoPath).catch(() => null);
        if (!remoteUrl) {
          continue;
        }
        const remote = parseGitHubRemote(remoteUrl);
        if (!remote) {
          continue;
        }
        const key = `${remote.owner}/${remote.repo}`;
        let bucket = byRemote.get(key);
        if (!bucket) {
          bucket = {
            owner: remote.owner,
            repo: remote.repo,
            ownedPrNumbers: new Set<number>(),
            unresolvedLiveBranches: new Set<string>(),
            liveBranches: new Set<string>(),
          };
          byRemote.set(key, bucket);
        }

        const repoStatuses = worktree.lastKnownPrStatus?.repos ?? [];
        const matching = repoStatuses.filter((candidate) =>
          repoId === undefined ? true : candidate.repoId === repoId,
        );
        const observed = matching.filter(
          (candidate) => candidate.status !== null,
        );
        for (const candidate of observed) {
          if (candidate.status) {
            bucket.ownedPrNumbers.add(candidate.status.prNumber);
          }
        }
        const branch = await getCurrentBranch(repoPath).catch(() => '');
        if (branch) {
          bucket.liveBranches.add(branch);
          if (observed.length === 0) {
            bucket.unresolvedLiveBranches.add(branch);
          }
        }
      }
    }

    for (const bucket of Array.from(byRemote.values())) {
      repos.push({
        projectId: entry.id,
        repoId: bucket.repo,
        repoName: bucket.repo,
        owner: bucket.owner,
        repo: bucket.repo,
        dedupeByPrNumberOnly: entry.type === 'single-repo',
        ownedPrNumbers: bucket.ownedPrNumbers,
        unresolvedLiveBranches: bucket.unresolvedLiveBranches,
        liveBranches: bucket.liveBranches,
      });
    }
  }
  return repos;
}

let cachedViewerLogin: string | null = null;

export function invalidateReconcileViewerCache(): void {
  cachedViewerLogin = null;
}

export async function getViewerLogin(): Promise<string | null> {
  if (cachedViewerLogin) {
    return cachedViewerLogin;
  }
  try {
    const client = getGitHubClient();
    const response = await client.enqueue(
      (octokit) => octokit.users.getAuthenticated(),
      'normal',
      { operation: 'read', idempotency: 'safe' },
    );
    const login = response.data.login;
    if (cachedViewerLogin === null) {
      cachedViewerLogin = login;
    }
    return login;
  } catch (error) {
    logMainProcessWarn(
      '[pr-reconcile] Could not resolve the authenticated GitHub user',
      error,
    );
    return null;
  }
}

function toCheckStatus(
  state: string | undefined,
): PrCheckStatusValue | undefined {
  switch (state) {
    case 'SUCCESS':
      return 'passing';
    case 'FAILURE':
    case 'ERROR':
      return 'failing';
    case 'PENDING':
    case 'EXPECTED':
      return 'pending';
    default:
      return undefined;
  }
}

function toPrState(
  state: string | undefined,
  isDraft: boolean | undefined,
): PrStateValue | undefined {
  switch (state) {
    case 'MERGED':
      return 'merged';
    case 'CLOSED':
      return 'closed';
    case 'OPEN':
      return isDraft === true ? 'draft' : 'open';
    default:
      return undefined;
  }
}

function isAtOrAfter(iso: string | null | undefined, since: Date): boolean {
  if (!iso) {
    return false;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms >= since.getTime();
}

function toReviewStatus(
  decision: string | null | undefined,
): PrReviewStatusValue | undefined {
  switch (decision) {
    case 'APPROVED':
      return 'approved';
    case 'CHANGES_REQUESTED':
      return 'changes_requested';
    case 'REVIEW_REQUIRED':
      return 'pending';
    default:
      return undefined;
  }
}

function toIsoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export async function listPullRequestsByViewer(
  repo: ReconcilableRepo,
  since: Date,
): Promise<PullRequestRecord[]> {
  const login = await getViewerLogin();
  if (!login) {
    return [];
  }
  const client = getGitHubClient();
  const q = [
    `repo:${repo.owner}/${repo.repo}`,
    'is:pr',
    `author:${login}`,
    `updated:>=${toIsoDate(since)}`,
  ].join(' ');

  const records: PullRequestRecord[] = [];
  let cursor: string | null = null;
  while (records.length < SEARCH_RESULT_CEILING) {
    const observedAt = new Date().toISOString();
    const response: SearchGraphQlResponse = await client.enqueue(
      (octokit) =>
        octokit.graphql<SearchGraphQlResponse>(VIEWER_PRS_QUERY, { q, cursor }),
      'normal',
      { operation: 'read', idempotency: 'safe', resource: 'graphql' },
    );
    for (const node of response.search.nodes) {
      if (!node?.number || !node.url || !node.createdAt) {
        continue;
      }
      const state = toPrState(node.state, node.isDraft);
      if (state === undefined) {
        continue;
      }
      const inWindow =
        state === 'merged'
          ? isAtOrAfter(node.mergedAt, since)
          : isAtOrAfter(node.createdAt, since) ||
            isAtOrAfter(node.closedAt, since);
      if (!inWindow) {
        continue;
      }
      const checkStatus = toCheckStatus(
        node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state,
      );
      const reviewStatus = toReviewStatus(node.reviewDecision);
      records.push({
        prNumber: node.number,
        title: node.title ?? '',
        prUrl: node.url,
        state,
        openedAt: node.createdAt,
        ...(node.updatedAt ? { prUpdatedAt: node.updatedAt } : {}),
        lastCheckedAt: observedAt,
        ...(state === 'merged' && node.mergedAt
          ? { mergedAt: node.mergedAt }
          : {}),
        headRefName: node.headRefName,
        additions: node.additions,
        deletions: node.deletions,
        changedFiles: node.changedFiles,
        commentCount: node.comments?.totalCount ?? 0,
        ...(checkStatus !== undefined ? { checkStatus } : {}),
        ...(reviewStatus !== undefined ? { reviewStatus } : {}),
      });
    }
    if (!response.search.pageInfo.hasNextPage) {
      return records;
    }
    cursor = response.search.pageInfo.endCursor;
  }
  logMainProcessWarn(
    '[pr-reconcile] Hit the GitHub search result ceiling; some PRs may be omitted',
    { repo: `${repo.owner}/${repo.repo}`, ceiling: SEARCH_RESULT_CEILING },
  );
  return records;
}
