import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { invalidateGitHubPullRequest } from './github-pr-read-model';
import type { GitHubClient } from './pull-request-client';

export async function updateGitHubPullRequest(
  ref: { owner: string; repo: string; number: number },
  patch: { title?: string; body?: string; base?: string },
  client: GitHubClient,
): Promise<{ number: number; url: string }> {
  try {
    const result = await client.enqueue(
      (octokit) =>
        octokit.pulls.update({
          owner: ref.owner,
          repo: ref.repo,
          pull_number: ref.number,
          ...(patch.title === undefined ? {} : { title: patch.title }),
          ...(patch.body === undefined ? {} : { body: patch.body }),
          ...(patch.base === undefined ? {} : { base: patch.base }),
        }),
      'high',
      { operation: 'mutation', idempotency: 'unsafe' },
    );
    return { number: ref.number, url: result.data.html_url };
  } finally {
    invalidateGitHubPullRequest({
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
    });
  }
}

export async function createGitHubPullRequest(
  remote: { owner: string; repo: string },
  input: {
    title: string;
    body: string;
    head: string;
    base: string;
    draft: boolean;
  },
  client: GitHubClient,
): Promise<{ number: number; url: string }> {
  const result = await client.enqueue(
    (octokit) =>
      octokit.pulls.create({
        owner: remote.owner,
        repo: remote.repo,
        title: input.title,
        body: input.body,
        head: input.head,
        base: input.base,
        draft: input.draft,
      }),
    'high',
    { operation: 'mutation', idempotency: 'unsafe' },
  );
  return { number: result.data.number, url: result.data.html_url };
}

export async function findOpenGitHubPullRequestForBranch(
  remote: { owner: string; repo: string },
  branchName: string,
  client: GitHubClient,
  signal?: AbortSignal,
): Promise<{ number: number; url: string } | null> {
  const response = await client.enqueue(
    (octokit) =>
      octokit.pulls.list({
        owner: remote.owner,
        repo: remote.repo,
        head: `${remote.owner}:${branchName}`,
        state: 'open',
        per_page: 1,
      }),
    'high',
    { operation: 'read', idempotency: 'safe', ...(signal ? { signal } : {}) },
  );
  const [pullRequest] = response.data;
  return pullRequest
    ? { number: pullRequest.number, url: pullRequest.html_url }
    : null;
}

export async function closeGitHubPullRequest(
  ref: { owner: string; repo: string; number: number },
  client: GitHubClient,
): Promise<{ number: number; url: string }> {
  try {
    const result = await client.enqueue(
      (octokit) =>
        octokit.pulls.update({
          owner: ref.owner,
          repo: ref.repo,
          pull_number: ref.number,
          state: 'closed',
        }),
      'high',
      { operation: 'mutation', idempotency: 'unsafe' },
    );
    return { number: ref.number, url: result.data.html_url };
  } finally {
    invalidateGitHubPullRequest({
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
    });
  }
}

export async function reopenGitHubPullRequest(
  ref: { owner: string; repo: string; number: number },
  client: GitHubClient,
): Promise<{ number: number; url: string }> {
  try {
    const result = await client.enqueue(
      (octokit) =>
        octokit.pulls.update({
          owner: ref.owner,
          repo: ref.repo,
          pull_number: ref.number,
          state: 'open',
        }),
      'high',
      { operation: 'mutation', idempotency: 'unsafe' },
    );
    return { number: ref.number, url: result.data.html_url };
  } finally {
    invalidateGitHubPullRequest({
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
    });
  }
}

export async function replaceGitHubPullRequestLabels(
  ref: { owner: string; repo: string; number: number },
  labels: readonly string[],
  client: GitHubClient,
): Promise<void> {
  try {
    await client.enqueue(
      (octokit) =>
        octokit.issues.setLabels({
          owner: ref.owner,
          repo: ref.repo,
          issue_number: ref.number,
          labels: [...labels],
        }),
      'high',
      { operation: 'mutation', idempotency: 'unsafe' },
    );
  } finally {
    invalidateGitHubPullRequest({
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
    });
  }
}

export async function requestGitHubPullRequestReviewers(
  ref: { owner: string; repo: string; number: number },
  reviewers: readonly string[],
  client: GitHubClient,
): Promise<void> {
  try {
    await client.enqueue(
      (octokit) =>
        octokit.pulls.requestReviewers({
          owner: ref.owner,
          repo: ref.repo,
          pull_number: ref.number,
          reviewers: [...reviewers],
        }),
      'high',
      { operation: 'mutation', idempotency: 'unsafe' },
    );
  } finally {
    invalidateGitHubPullRequest({
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
    });
  }
}

function startsWithBranchNotFound(value: unknown): boolean {
  return typeof value === 'string' && /^\s*branch not found\b/i.test(value);
}

function isMissingBranch(error: unknown): boolean {
  if (!isRecord(error) || error.status !== 404) return false;
  const response = isRecord(error.cause) ? error.cause.response : undefined;
  return (
    startsWithBranchNotFound(error.message) ||
    (isRecord(error.cause) && startsWithBranchNotFound(error.cause.message)) ||
    (isRecord(response) &&
      isRecord(response.data) &&
      startsWithBranchNotFound(response.data.message))
  );
}

function isRedirect(error: unknown): boolean {
  return (
    isRecord(error) &&
    typeof error.status === 'number' &&
    error.status >= 300 &&
    error.status < 400
  );
}

export async function readGitHubBranchHead(
  remote: { owner: string; repo: string },
  branchName: string,
  client: GitHubClient,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const response = await client.enqueue(
      (octokit) =>
        octokit.repos.getBranch({
          owner: remote.owner,
          repo: remote.repo,
          branch: branchName,
        }),
      'high',
      { operation: 'read', idempotency: 'safe', ...(signal ? { signal } : {}) },
    );
    return response.data.name === branchName ? response.data.commit.sha : null;
  } catch (error) {
    if (isMissingBranch(error) || isRedirect(error)) return null;
    throw error;
  }
}
