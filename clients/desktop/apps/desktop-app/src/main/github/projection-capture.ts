import type {
  GitHubMergePolicy,
  GitHubMergeResult,
  GitHubPullRequestRecord,
  GitHubPullRequestRef,
} from '@canopy/core-runtime/node/github/request-handle';
import { AsyncLocalStorage } from 'node:async_hooks';

export interface PullRequestWriteCapture {
  readonly kind: 'write';
  mutationSent?: boolean;
  written?: { number: number; url: string; created: boolean };
}

export interface PullRequestMergeCapture {
  readonly kind: 'merge';
  policyRead?: {
    readonly ref: GitHubPullRequestRef;
    readonly record: GitHubPullRequestRecord;
  };
  policy?: GitHubMergePolicy;
  policyConsumed?: boolean;
  current?: GitHubPullRequestRecord;
  mutationSent?: boolean;
  result?: GitHubMergeResult;
}

export type GitHubProjectionCapture =
  | PullRequestMergeCapture
  | PullRequestWriteCapture;

const projection = new AsyncLocalStorage<GitHubProjectionCapture>();

export function runInGitHubProjection<T>(
  capture: GitHubProjectionCapture,
  call: () => Promise<T>,
): Promise<T> {
  return projection.run(capture, call);
}

export function currentGitHubProjection(): GitHubProjectionCapture | undefined {
  return projection.getStore();
}
