import {
  classifyError,
  readErrorClassification,
} from '@canopy/protocol/app-errors/classification';
import type {
  CorePullRequest,
  CorePullRequestMergeQueueGetParams,
  CorePullRequestMergeQueueGetResult,
  CorePullRequestMergeParams,
  CorePullRequestState,
  GITHUB_STORED_CREDENTIAL_STATES,
  GITHUB_TOKEN_SOURCES,
} from '@canopy/protocol/canopy-core';

export interface GitHubCredentialDescription {
  readonly tokenSource: (typeof GITHUB_TOKEN_SOURCES)[number];
  readonly storedCredential: (typeof GITHUB_STORED_CREDENTIAL_STATES)[number];
}

export interface GitHubRepositoryRef {
  readonly owner: string;
  readonly repo: string;
}

export interface GitHubPullRequestRef extends GitHubRepositoryRef {
  readonly number: number;
}

export type GitHubPullRequestRecord = Readonly<
  Omit<
    CorePullRequest,
    'pullRequestId' | 'integrationId' | 'repositoryId' | 'revision'
  >
>;

export interface GitHubPullRequestReadOptions {
  readonly refresh: boolean;
  readonly signal?: AbortSignal;
}

export interface GitHubPullRequestPageRequest {
  readonly states: readonly CorePullRequestState[];
  readonly first: number;
  readonly after: string | null;
}

export interface GitHubPullRequestPage {
  readonly pullRequests: readonly GitHubPullRequestRecord[];
  readonly endCursor: string | null;
}

export const GITHUB_REPOSITORY_PERMISSIONS = ['pull', 'push', 'admin'] as const;

export interface GitHubRepositoryRecord {
  readonly fullName: string;
  readonly webUrl: string;
  readonly permissions: readonly (typeof GITHUB_REPOSITORY_PERMISSIONS)[number][];
  readonly updatedAt: string | null;
}

export interface GitHubRepositorySnapshot {
  readonly snapshotId: string;
  readonly repositories: readonly GitHubRepositoryRecord[];
}

export interface GitHubCallOptions {
  readonly signal?: AbortSignal;
}

export interface GitHubBranchHead {
  readonly sha: string;
}

export interface GitHubPullRequestLocator {
  readonly number: number;
  readonly url: string;
}

export interface GitHubPullRequestCreateInput {
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly body: string;
  readonly draft: boolean;
}

export interface GitHubPullRequestUpdateInput {
  readonly title?: string;
  readonly body?: string;
  readonly baseBranch?: string;
}

export const GITHUB_REQUEST_ERROR_CODES = [
  'not_authenticated',
  'not_found',
  'rate_limited',
  'timeout',
  'unavailable',
  'cancelled',
  'invalid_response',
  'projection_unavailable',
  'duplicate',
  'base_rejected',
  'merge_queue_required',
  'head_mismatch',
  'not_mergeable',
] as const;

export type GitHubRequestErrorCode =
  (typeof GITHUB_REQUEST_ERROR_CODES)[number];

export class GitHubRequestError extends Error {
  readonly code: GitHubRequestErrorCode;
  readonly retryAfterMs?: number;
  declare readonly cause?: unknown;

  constructor(
    code: GitHubRequestErrorCode,
    message: string,
    options: { cause?: unknown; retryAfterMs?: number } = {},
  ) {
    super(message);
    this.name = 'GitHubRequestError';
    this.code = code;
    const unclassified = readErrorClassification(options.cause) ? null : code;
    if (unclassified === 'not_authenticated')
      classifyError(this, 'external.sign_in_required');
    else if (unclassified === 'timeout' || unclassified === 'unavailable')
      classifyError(this, 'external.service_unavailable');
    else if (unclassified === 'rate_limited') {
      const delay = options.retryAfterMs;
      const retryAt =
        typeof delay === 'number' && Number.isFinite(delay) && delay >= 0
          ? Math.round(Date.now() + delay)
          : undefined;
      classifyError(this, 'external.rate_limited', {
        retryAt:
          retryAt !== undefined && Number.isSafeInteger(retryAt)
            ? retryAt
            : undefined,
      });
    }
    if (options.cause !== undefined) this.cause = options.cause;
    if (options.retryAfterMs !== undefined)
      this.retryAfterMs = options.retryAfterMs;
  }
}

export interface GitHubMergePolicy {
  readonly allowedStrategies: readonly NonNullable<
    CorePullRequestMergeParams['strategy']
  >[];
  readonly preferredStrategy: NonNullable<
    CorePullRequestMergeParams['strategy']
  >;
  readonly queueRequired: boolean;
}

export interface GitHubMergeResult {
  readonly projection?: GitHubPullRequestRecord | null;
  readonly outcome: 'merged' | 'enqueued';
  readonly newlyMerged?: boolean;
  readonly mergeMethod: NonNullable<CorePullRequestMergeParams['strategy']>;
  readonly mergeCommitSha: string | null;
  readonly queuePosition?: number | null;
}

export interface GitHubRequestHandle {
  describe(): Promise<GitHubCredentialDescription>;
  getMergeQueue(
    params: CorePullRequestMergeQueueGetParams,
    options: GitHubCallOptions,
  ): Promise<CorePullRequestMergeQueueGetResult>;
  getMergePolicy(
    ref: GitHubPullRequestRef,
    options: GitHubCallOptions,
  ): Promise<GitHubMergePolicy>;
  mergePullRequest(
    ref: GitHubPullRequestRef,
    input: Pick<CorePullRequestMergeParams, 'expectedHeadSha' | 'strategy'>,
    policy: GitHubMergePolicy,
  ): Promise<GitHubMergeResult>;
  getPullRequest(
    ref: GitHubPullRequestRef,
    options: GitHubPullRequestReadOptions,
  ): Promise<GitHubPullRequestRecord>;
  listPullRequests(
    repository: GitHubRepositoryRef,
    page: GitHubPullRequestPageRequest,
    options: GitHubCallOptions,
  ): Promise<GitHubPullRequestPage>;
  listRepositories(
    options: GitHubCallOptions,
  ): Promise<GitHubRepositorySnapshot>;
  getBranchHead(
    repository: GitHubRepositoryRef,
    branch: string,
    options: GitHubCallOptions,
  ): Promise<GitHubBranchHead | null>;
  createPullRequest(
    repository: GitHubRepositoryRef,
    input: GitHubPullRequestCreateInput,
  ): Promise<GitHubPullRequestLocator>;
  findOpenPullRequest(
    repository: GitHubRepositoryRef,
    headBranch: string,
    options: GitHubCallOptions,
  ): Promise<GitHubPullRequestLocator | null>;
  updatePullRequest(
    ref: GitHubPullRequestRef,
    input: GitHubPullRequestUpdateInput,
  ): Promise<GitHubPullRequestLocator>;
  closePullRequest(
    ref: GitHubPullRequestRef,
  ): Promise<GitHubPullRequestLocator>;
  reopenPullRequest(
    ref: GitHubPullRequestRef,
  ): Promise<GitHubPullRequestLocator>;
  replacePullRequestLabels(
    ref: GitHubPullRequestRef,
    labels: readonly string[],
  ): Promise<void>;
  requestPullRequestReviewers(
    ref: GitHubPullRequestRef,
    reviewers: readonly string[],
  ): Promise<void>;
}
