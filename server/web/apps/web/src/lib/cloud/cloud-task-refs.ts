import type { RemoteControlTaskRef } from '@canopy/protocol/remote-control/shell';
import {
  GitHubApiError,
  listOpenPullRequests,
  listRepositoryBranches,
  type GitHubPullRequestSource,
  type GitHubRepositoryBranch,
} from '@/lib/github/app-client';
import { prisma } from '@/lib/prisma';
import {
  CloudProjectRepositoryError,
  resolveCloudProjectRepository,
} from './cloud-project-repository';
import { listCloudWorktreeBranchHolders } from './cloud-worktree-branch-holders';

const INVALID_ARGUMENT_MESSAGE = 'Invalid task reference list request.';
const GITHUB_NOT_CONNECTED_MESSAGE =
  'GitHub is not connected for this repository.';
const LISTING_FAILED_MESSAGE = 'Task references could not be listed.';
const PAGE_SIZE = 100;
// shortcut: cap each raw GitHub listing at 10 pages; past that, the fetched list simply ends.
const MAX_RAW_PAGES = 10;

export type CloudTaskRefsErrorCode =
  | 'invalid_argument'
  | 'github_not_connected'
  | 'listing_failed';

const ERROR_MESSAGES: Record<CloudTaskRefsErrorCode, string> = {
  invalid_argument: INVALID_ARGUMENT_MESSAGE,
  github_not_connected: GITHUB_NOT_CONNECTED_MESSAGE,
  listing_failed: LISTING_FAILED_MESSAGE,
};

export class CloudTaskRefsError extends Error {
  readonly code: CloudTaskRefsErrorCode;

  constructor(code: CloudTaskRefsErrorCode) {
    super(ERROR_MESSAGES[code]);
    this.name = 'CloudTaskRefsError';
    this.code = code;
  }
}

interface TaskRefListInput {
  userId: number;
  workspaceExternalId: string;
  kind?: 'branch' | 'pr';
  query?: string;
  limit: number;
  offset: number;
}

function invalidArgument(): never {
  throw new CloudTaskRefsError('invalid_argument');
}

function validateInput(input: TaskRefListInput): void {
  if (
    !Number.isSafeInteger(input.userId) ||
    input.userId < 1 ||
    typeof input.workspaceExternalId !== 'string' ||
    input.workspaceExternalId.length === 0
  ) {
    invalidArgument();
  }
  if (
    input.kind !== undefined &&
    input.kind !== 'branch' &&
    input.kind !== 'pr'
  ) {
    invalidArgument();
  }
  if (
    input.query !== undefined &&
    (typeof input.query !== 'string' ||
      input.query.length < 1 ||
      input.query.length > 200)
  ) {
    invalidArgument();
  }
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100) {
    invalidArgument();
  }
  if (!Number.isSafeInteger(input.offset) || input.offset < 0) {
    invalidArgument();
  }
}

function desiredRowCount(offset: number, limit: number): number {
  if (offset > Number.MAX_SAFE_INTEGER - limit - 1) {
    return Number.MAX_SAFE_INTEGER;
  }
  return offset + limit + 1;
}

function compareCodepoint(left: string, right: string): number {
  const leftPoints = Array.from(
    left,
    (character) => character.codePointAt(0) ?? 0,
  );
  const rightPoints = Array.from(
    right,
    (character) => character.codePointAt(0) ?? 0,
  );
  const sharedLength = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const leftPoint = leftPoints[index] ?? 0;
    const rightPoint = rightPoints[index] ?? 0;
    if (leftPoint !== rightPoint) return leftPoint - rightPoint;
  }
  return leftPoints.length - rightPoints.length;
}

function matchesQuery(value: string, query: string | undefined): boolean {
  return (
    query === undefined || value.toLowerCase().includes(query.toLowerCase())
  );
}

function toBranchRefs(
  branches: readonly GitHubRepositoryBranch[],
  defaultBranch: string,
  holders: ReadonlyMap<string, string>,
): RemoteControlTaskRef[] {
  return [...branches]
    .filter((branch) => branch.name.length > 0)
    .sort((left, right) => {
      const leftIsDefault = left.name === defaultBranch;
      const rightIsDefault = right.name === defaultBranch;
      if (leftIsDefault !== rightIsDefault) return leftIsDefault ? -1 : 1;
      return compareCodepoint(left.name, right.name);
    })
    .map((branch) => {
      const checkedOutWorktreeId = holders.get(branch.name);
      return {
        kind: 'branch',
        name: branch.name,
        local: false,
        remote: true,
        isDefault: branch.name === defaultBranch,
        ...(checkedOutWorktreeId === undefined ? {} : { checkedOutWorktreeId }),
      };
    });
}

function filterBranchRefs(
  branches: readonly GitHubRepositoryBranch[],
  query: string | undefined,
): GitHubRepositoryBranch[] {
  return branches.filter((branch) => matchesQuery(branch.name, query));
}

function comparePullRequests(
  left: GitHubPullRequestSource,
  right: GitHubPullRequestSource,
): number {
  const leftTime = Date.parse(left.updatedAt);
  const rightTime = Date.parse(right.updatedAt);
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime)) {
    if (leftTime !== rightTime) return rightTime - leftTime;
  } else if (left.updatedAt !== right.updatedAt) {
    return compareCodepoint(right.updatedAt, left.updatedAt);
  }
  return right.number - left.number;
}

function filteredPullRequests(
  rows: readonly GitHubPullRequestSource[],
  query: string | undefined,
  providerRepoId: string,
): GitHubPullRequestSource[] {
  const unique = new Map<number, GitHubPullRequestSource>();
  for (const row of rows) {
    const matchesPullRequestQuery =
      query === undefined ||
      String(row.number).includes(query) ||
      matchesQuery(row.title, query) ||
      matchesQuery(row.headRef, query);
    if (
      row.state !== 'open' ||
      row.merged ||
      row.headRepoId === null ||
      row.headRepoId !== providerRepoId ||
      !matchesPullRequestQuery
    ) {
      continue;
    }
    const existing = unique.get(row.number);
    if (existing === undefined || comparePullRequests(row, existing) < 0) {
      unique.set(row.number, row);
    }
  }
  return [...unique.values()].sort(comparePullRequests);
}

function hasCompleteBoundaryTie(
  rawRows: readonly GitHubPullRequestSource[],
  candidates: readonly GitHubPullRequestSource[],
  desiredCount: number,
): boolean {
  const boundary = candidates[desiredCount - 1];
  const rawTail = rawRows[rawRows.length - 1];
  if (boundary === undefined || rawTail === undefined) return false;
  const boundaryTime = Date.parse(boundary.updatedAt);
  const tailTime = Date.parse(rawTail.updatedAt);
  return (
    Number.isFinite(boundaryTime) &&
    Number.isFinite(tailTime) &&
    tailTime < boundaryTime
  );
}

async function listAllBranches(
  installationId: number,
  owner: string,
  repo: string,
): Promise<GitHubRepositoryBranch[]> {
  const rows: GitHubRepositoryBranch[] = [];
  for (let page = 1; page <= MAX_RAW_PAGES; page += 1) {
    const pageRows = await listRepositoryBranches(installationId, owner, repo, {
      page,
      perPage: PAGE_SIZE,
    });
    rows.push(...pageRows);
    if (pageRows.length < PAGE_SIZE) break;
  }
  return rows;
}

async function listEnoughPullRequests(
  installationId: number,
  owner: string,
  repo: string,
  providerRepoId: string,
  query: string | undefined,
  desiredCount: number,
): Promise<GitHubPullRequestSource[]> {
  const rows: GitHubPullRequestSource[] = [];
  for (let page = 1; page <= MAX_RAW_PAGES; page += 1) {
    const pageRows = await listOpenPullRequests(installationId, owner, repo, {
      page,
      perPage: PAGE_SIZE,
    });
    rows.push(...pageRows);
    const candidates = filteredPullRequests(rows, query, providerRepoId);
    if (pageRows.length < PAGE_SIZE) break;
    if (
      candidates.length >= desiredCount &&
      hasCompleteBoundaryTie(rows, candidates, desiredCount)
    ) {
      break;
    }
  }
  return rows;
}

function mapGitHubListingError(error: unknown): CloudTaskRefsError {
  if (error instanceof GitHubApiError && error.kind === 'unauthorized') {
    return new CloudTaskRefsError('github_not_connected');
  }
  return new CloudTaskRefsError('listing_failed');
}

function toPullRequestRefs(
  pullRequests: readonly GitHubPullRequestSource[],
  holders: ReadonlyMap<string, string>,
): RemoteControlTaskRef[] {
  return pullRequests.map((pullRequest) => {
    const checkedOutWorktreeId = holders.get(pullRequest.headRef);
    return {
      kind: 'pr',
      number: pullRequest.number,
      title: pullRequest.title,
      headBranch: pullRequest.headRef,
      baseBranch: pullRequest.baseRef,
      draft: pullRequest.draft,
      updatedAt: pullRequest.updatedAt,
      ...(checkedOutWorktreeId === undefined ? {} : { checkedOutWorktreeId }),
    };
  });
}

/** Lists a project's remote branches and open same-repository pull requests. */
export async function listCloudTaskRefs(input: {
  userId: number;
  workspaceExternalId: string;
  kind?: 'branch' | 'pr';
  query?: string;
  limit: number;
  offset: number;
}): Promise<{ items: RemoteControlTaskRef[]; nextOffset?: number }> {
  validateInput(input);
  const project = await resolveCloudProjectRepository({
    userId: input.userId,
    workspaceExternalId: input.workspaceExternalId,
  });

  let holders: ReadonlyMap<string, string> | undefined;
  const getHolders = async (): Promise<ReadonlyMap<string, string>> => {
    if (holders !== undefined) return holders;
    const workspace = await prisma.cloudWorkspace.findUnique({
      where: { externalId: input.workspaceExternalId },
      select: { id: true },
    });
    if (workspace === null) {
      throw new CloudProjectRepositoryError('project_not_found');
    }
    holders = await listCloudWorktreeBranchHolders({
      workspaceId: workspace.id,
      repositoryExternalId: project.repositoryExternalId,
    });
    return holders;
  };

  let branchRefs: RemoteControlTaskRef[] = [];
  if (input.kind !== 'pr') {
    let branches: GitHubRepositoryBranch[];
    try {
      branches = await listAllBranches(
        project.installationId,
        project.ownerLogin,
        project.repoName,
      );
    } catch (error) {
      throw mapGitHubListingError(error);
    }
    const filteredBranches = filterBranchRefs(branches, input.query);
    if (filteredBranches.length > 0) {
      branchRefs = toBranchRefs(
        filteredBranches,
        project.defaultBranch,
        await getHolders(),
      );
    }
  }

  let pullRequestRefs: RemoteControlTaskRef[] = [];
  if (input.kind !== 'branch') {
    const desiredPullRequestCount = Math.max(
      0,
      desiredRowCount(input.offset, input.limit) - branchRefs.length,
    );
    if (desiredPullRequestCount > 0) {
      let pullRequests: GitHubPullRequestSource[];
      try {
        pullRequests = await listEnoughPullRequests(
          project.installationId,
          project.ownerLogin,
          project.repoName,
          project.providerRepoId,
          input.query,
          desiredPullRequestCount,
        );
      } catch (error) {
        throw mapGitHubListingError(error);
      }
      const filteredRequests = filteredPullRequests(
        pullRequests,
        input.query,
        project.providerRepoId,
      );
      if (filteredRequests.length > 0) {
        pullRequestRefs = toPullRequestRefs(
          filteredRequests,
          await getHolders(),
        );
      }
    }
  }

  const allRefs = [...branchRefs, ...pullRequestRefs];
  const start = Math.min(input.offset, allRefs.length);
  const items = allRefs.slice(start, start + input.limit);
  const nextOffset = input.offset + items.length;
  if (nextOffset > input.offset && nextOffset < allRefs.length) {
    return { items, nextOffset };
  }
  return { items };
}
