import {
  closeGitHubPullRequest as closeWithClient,
  createGitHubPullRequest as createWithClient,
  findOpenGitHubPullRequestForBranch as findOpenWithClient,
  readGitHubBranchHead as readBranchHeadWithClient,
  updateGitHubPullRequest as updateWithClient,
} from '@canopy/desktop-shared/node/github/pull-request-writes';
import { getGitHubClient } from './github-client';

export function updateGitHubPullRequest(
  ref: { owner: string; repo: string; number: number },
  patch: { title?: string; body?: string; base?: string },
): Promise<{ number: number; url: string }> {
  return updateWithClient(ref, patch, getGitHubClient());
}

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

export function findOpenGitHubPullRequestForBranch(
  remote: { owner: string; repo: string },
  branchName: string,
  signal?: AbortSignal,
): Promise<{ number: number; url: string } | null> {
  return findOpenWithClient(remote, branchName, getGitHubClient(), signal);
}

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

export function closeGitHubPullRequest(ref: {
  owner: string;
  repo: string;
  number: number;
}): Promise<{ number: number; url: string }> {
  return closeWithClient(ref, getGitHubClient());
}
