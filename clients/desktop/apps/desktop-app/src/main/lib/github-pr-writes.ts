import {
  closeGitHubPullRequest as closeWithClient,
  createGitHubPullRequest as createWithClient,
  findOpenGitHubPullRequestForBranch as findOpenWithClient,
  readGitHubBranchHead as readBranchHeadWithClient,
  reopenGitHubPullRequest as reopenWithClient,
  replaceGitHubPullRequestLabels as replaceLabelsWithClient,
  requestGitHubPullRequestReviewers as requestReviewersWithClient,
  updateGitHubPullRequest as updateWithClient,
} from '@canopy/desktop-shared/node/github/pull-request-writes';
import { getGitHubClient } from './github-client';

// Electron main's pull request writes and the reads they need (CAN-4109),
// over its GitHub client. The calls themselves are shared with the daemon.

/** One `pulls.update`; the shared read model then forgets the pull request. */
export function updateGitHubPullRequest(
  ref: { owner: string; repo: string; number: number },
  patch: { title?: string; body?: string; base?: string },
): Promise<{ number: number; url: string }> {
  return updateWithClient(ref, patch, getGitHubClient());
}

/** One `pulls.create`, never aborted once sent. */
export function createGitHubPullRequest(
  remote: { owner: string; repo: string },
  input: {
    title: string;
    body: string;
    head: string;
    base: string;
    draft: boolean;
  },
): Promise<{ number: number; url: string }> {
  return createWithClient(remote, input, getGitHubClient());
}

/** The open pull request of a head branch in the repository, or `null`. */
export function findOpenGitHubPullRequestForBranch(
  remote: { owner: string; repo: string },
  branchName: string,
  signal?: AbortSignal,
): Promise<{ number: number; url: string } | null> {
  return findOpenWithClient(remote, branchName, getGitHubClient(), signal);
}

/** The branch's commit on GitHub, or `null` when GitHub has no such branch. */
export function readGitHubBranchHead(
  remote: { owner: string; repo: string },
  branchName: string,
  signal?: AbortSignal,
): Promise<string | null> {
  return readBranchHeadWithClient(
    remote,
    branchName,
    getGitHubClient(),
    signal,
  );
}

/** Closes the PR via `state: 'closed'`; the shared read model forgets it. */
export function closeGitHubPullRequest(ref: {
  owner: string;
  repo: string;
  number: number;
}): Promise<{ number: number; url: string }> {
  return closeWithClient(ref, getGitHubClient());
}

/** Reopens the PR via `state: 'open'`; the shared read model forgets it. */
export function reopenGitHubPullRequest(ref: {
  owner: string;
  repo: string;
  number: number;
}): Promise<{ number: number; url: string }> {
  return reopenWithClient(ref, getGitHubClient());
}

/** Replaces the full label set; the shared read model forgets the PR. */
export function replaceGitHubPullRequestLabels(
  ref: { owner: string; repo: string; number: number },
  labels: readonly string[],
): Promise<void> {
  return replaceLabelsWithClient(ref, labels, getGitHubClient());
}

/** Requests reviewers; the shared read model forgets the PR. */
export function requestGitHubPullRequestReviewers(
  ref: { owner: string; repo: string; number: number },
  reviewers: readonly string[],
): Promise<void> {
  return requestReviewersWithClient(ref, reviewers, getGitHubClient());
}
