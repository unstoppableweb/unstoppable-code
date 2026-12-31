import { GITHUB_CLOUD_ERROR_COPY } from '@/lib/github/cloud-connection-errors';

export const CLOUD_PULL_REQUEST_ERROR_CODES = [
  'not-found',
  'invalid-request',
  'repository-not-ready',
  'repository-required',
  'stale-state',
  'github-disconnected',
  'github-needs-reauth',
  'github-forbidden',
  'github-rate-limited',
  'github-unavailable',
  'git-busy',
  'worktree-busy',
  'github-auth-pending',
  'git-network-unavailable',
  'git-failed',
  'push-rejected',
  'push-rejected-workflow',
  'push-rejected-protected-branch',
  'nothing-to-commit',
  'no-changes',
  'base-branch',
  'detached-head',
  'merge-not-ready',
  'merge-queue-required',
  'cancelled',
] as const;
export type CloudPullRequestErrorCode =
  (typeof CLOUD_PULL_REQUEST_ERROR_CODES)[number];

export type CloudPullRequestErrorStatus =
  | 400
  | 403
  | 404
  | 409
  | 429
  | 502
  | 503;

export const CLOUD_PULL_REQUEST_ERROR_STATUS: Readonly<
  Record<CloudPullRequestErrorCode, CloudPullRequestErrorStatus>
> = {
  'not-found': 404,
  'invalid-request': 400,
  'repository-not-ready': 409,
  'repository-required': 400,
  'stale-state': 409,
  'github-disconnected': 409,
  'github-needs-reauth': 409,
  'github-forbidden': 403,
  'github-rate-limited': 429,
  'github-unavailable': 502,
  'git-busy': 409,
  'worktree-busy': 409,
  'github-auth-pending': 409,
  'git-network-unavailable': 503,
  'git-failed': 502,
  'push-rejected': 409,
  'push-rejected-workflow': 409,
  'push-rejected-protected-branch': 409,
  'nothing-to-commit': 409,
  'no-changes': 409,
  'base-branch': 409,
  'detached-head': 409,
  'merge-not-ready': 409,
  'merge-queue-required': 409,
  cancelled: 409,
};

export const CLOUD_PULL_REQUEST_ERROR_COPY: Readonly<
  Record<CloudPullRequestErrorCode, string>
> = {
  'not-found': "This isn't available.",
  'invalid-request': "This request isn't valid. Refresh and try again.",
  'repository-not-ready':
    "This worktree's repository isn't ready yet. Try again in a moment.",
  'repository-required':
    'This worktree has more than one repository. Refresh and try again.',
  'stale-state':
    'The branch changed since this was shown. Check the latest status and try again.',
  'github-disconnected': GITHUB_CLOUD_ERROR_COPY['github-cloud-disconnected'],
  'github-needs-reauth': GITHUB_CLOUD_ERROR_COPY['github-cloud-needs-reauth'],
  'github-forbidden':
    "GitHub didn't allow this. Check that you can push to this repository and that the GitHub app can access it.",
  'github-rate-limited': GITHUB_CLOUD_ERROR_COPY['github-rate-limited'],
  'github-unavailable': GITHUB_CLOUD_ERROR_COPY['github-unavailable'],
  'git-busy':
    'The agent is working in this worktree. Try again when it finishes.',
  'worktree-busy': 'This worktree is busy. Try again in a moment.',
  'github-auth-pending':
    'A previous GitHub step for this worktree is still finishing. Try again in a moment.',
  'git-network-unavailable':
    "Pushing and pulling aren't available for cloud worktrees yet.",
  'git-failed': "Git couldn't finish this. Try again.",
  'push-rejected':
    'GitHub rejected this push. Your commits are kept in this worktree.',
  'push-rejected-workflow':
    "GitHub rejected this push because it changes GitHub Actions workflow files, which the GitHub app isn't allowed to update. Your commits are kept in this worktree.",
  'push-rejected-protected-branch':
    'GitHub rejected this push because the branch is protected. Your commits are kept in this worktree.',
  'nothing-to-commit': 'There are no changes to commit.',
  'no-changes': 'This branch has no changes to open a pull request for.',
  'base-branch': 'Switch to a feature branch to open a pull request.',
  'detached-head': 'Check out a branch to open a pull request.',
  'merge-not-ready': "This pull request can't be merged yet.",
  'merge-queue-required':
    'This branch uses a merge queue. Add the pull request to the queue on GitHub.',
  cancelled: 'The action was cancelled.',
};

export const CLOUD_PULL_REQUEST_REPOSITORY_REPLACED = 'repository-replaced';

export const CLOUD_PULL_REQUEST_HEAD_MISSING = 'head-missing';

export const CLOUD_PULL_REQUEST_DEADLINE_PASSED = 'deadline-passed';

export const CLOUD_PULL_REQUEST_MERGE_METHOD_CHANGED = 'merge-method-changed';

export function isCloudPullRequestErrorCode(
  value: unknown,
): value is CloudPullRequestErrorCode {
  return CLOUD_PULL_REQUEST_ERROR_CODES.some((code) => code === value);
}

export class CloudPullRequestError extends Error {
  readonly code: CloudPullRequestErrorCode;
  readonly status: CloudPullRequestErrorStatus;
  readonly retryAt: Date | null;
  readonly repositoryNames: readonly string[];

  constructor(
    code: CloudPullRequestErrorCode,
    options?: {
      readonly retryAt?: Date;
      readonly cause?: unknown;
      readonly repositoryNames?: readonly string[];
    },
  ) {
    super(CLOUD_PULL_REQUEST_ERROR_COPY[code], { cause: options?.cause });
    this.name = 'CloudPullRequestError';
    this.code = code;
    this.status = CLOUD_PULL_REQUEST_ERROR_STATUS[code];
    this.retryAt = options?.retryAt ?? null;
    this.repositoryNames = options?.repositoryNames ?? [];
  }
}

export interface CloudPullRequestErrorBody {
  readonly error: string;
  readonly code: CloudPullRequestErrorCode;
  readonly retryAt?: string;
}

export function toCloudPullRequestErrorBody(
  error: CloudPullRequestError,
): CloudPullRequestErrorBody {
  return {
    error: CLOUD_PULL_REQUEST_ERROR_COPY[error.code],
    code: error.code,
    ...(error.retryAt === null ? {} : { retryAt: error.retryAt.toISOString() }),
  };
}

export function readCloudPullRequestErrorCode(
  body: unknown,
): CloudPullRequestErrorCode | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return null;
  }
  const code: unknown = Reflect.get(body, 'code');
  return isCloudPullRequestErrorCode(code) ? code : null;
}

export function refuseCloudPastDeadline(
  deadlineAt: number | undefined,
  now: number,
): void {
  if (deadlineAt !== undefined && now >= deadlineAt)
    throw new CloudPullRequestError('cancelled', {
      cause: CLOUD_PULL_REQUEST_DEADLINE_PASSED,
    });
}
