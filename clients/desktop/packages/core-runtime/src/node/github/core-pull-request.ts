import { isGitHubRepositoryName } from '@canopy/protocol/reference-previews';
import {
  CORE_PULL_REQUEST_STATES,
  GITHUB_INTEGRATION_ID,
  type CanopyInstructionHandler,
  type CanopyQueryHandler,
  type CorePullRequest,
  type CorePullRequestCreateParams,
  type CorePullRequestListResult,
  type CorePullRequestUpdateParams,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '../../runtime/errors';
import {
  normalizePullRequestTitleQuery,
  PullRequestTitleQueryError,
} from '@canopy/protocol/pull-requests';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  createContinuations,
  gitHubFailure,
  keyedGitHubFailure,
} from './github-errors';
import {
  mintPullRequestId,
  mintRepositoryId,
  parsePullRequestId,
  parseRepositoryId,
  sameGitHubRepository,
  type RecordedRepositoryRef,
} from './pull-request-ids';
import {
  createPullRequestReceipts,
  type PullRequestReceipts,
} from './pull-request-receipts';
import {
  GitHubRequestError,
  type GitHubPullRequestLocator,
  type GitHubPullRequestRecord,
  type GitHubPullRequestUpdateInput,
  type GitHubRepositoryRef,
  type GitHubRequestHandle,
} from './request-handle';

export type RecordedRepositoryAccess = 'read' | 'write';

export interface CorePullRequestHost {
  readonly github: Omit<GitHubRequestHandle, 'describe' | 'listRepositories'>;
  searchPullRequests?(
    repository: RecordedRepositoryRef,
    query: string,
    limit: number,
    signal: AbortSignal,
  ): Promise<{
    github: GitHubRepositoryRef;
    records: readonly GitHubPullRequestRecord[];
  }>;
  resolveRepository(
    repository: RecordedRepositoryRef,
    access: RecordedRepositoryAccess,
  ): Promise<GitHubRepositoryRef | null>;
}

export interface PullRequestWriteReceipt {
  readonly github: GitHubRepositoryRef;
  readonly number: number;
  readonly created?: true;
}

export interface CorePullRequestHandlerOptions {
  readonly receipts?: PullRequestReceipts<PullRequestWriteReceipt>;
}

export interface CorePullRequestHandlers {
  'core.pullRequest.mergeQueue.get': CanopyQueryHandler<
    'core.pullRequest.mergeQueue.get',
    CanopyHandlerContext
  >;
  'core.pullRequest.get': CanopyQueryHandler<
    'core.pullRequest.get',
    CanopyHandlerContext
  >;
  'core.pullRequest.list': CanopyQueryHandler<
    'core.pullRequest.list',
    CanopyHandlerContext
  >;
}

export interface CorePullRequestInstructionHandlers {
  'core.pullRequest.merge': CanopyInstructionHandler<
    'core.pullRequest.merge',
    CanopyHandlerContext
  >;
  'core.pullRequest.create': CanopyInstructionHandler<
    'core.pullRequest.create',
    CanopyHandlerContext
  >;
  'core.pullRequest.update': CanopyInstructionHandler<
    'core.pullRequest.update',
    CanopyHandlerContext
  >;
  'core.pullRequest.close': CanopyInstructionHandler<
    'core.pullRequest.close',
    CanopyHandlerContext
  >;
  'core.pullRequest.reopen': CanopyInstructionHandler<
    'core.pullRequest.reopen',
    CanopyHandlerContext
  >;
  'core.pullRequest.labels.replace': CanopyInstructionHandler<
    'core.pullRequest.labels.replace',
    CanopyHandlerContext
  >;
  'core.pullRequest.reviewers.request': CanopyInstructionHandler<
    'core.pullRequest.reviewers.request',
    CanopyHandlerContext
  >;
}

const FAILURE_CODES = {
  notAuthenticated: 'core.pullRequest.notAuthenticated',
  notFound: 'core.pullRequest.notFound',
} as const;
const LIST_FAILURE_CODES = {
  notAuthenticated: 'core.pullRequest.notAuthenticated',
} as const;
const CREATE_FAILURE_CODES = {
  notAuthenticated: 'core.pullRequest.notAuthenticated',
  baseRejected: 'core.pullRequest.create.baseRejected',
  noCredential: 'core.pullRequest.noCredential',
} as const;
const UPDATE_FAILURE_CODES = {
  notAuthenticated: 'core.pullRequest.notAuthenticated',
  notFound: 'core.pullRequest.notFound',
  baseRejected: 'core.pullRequest.update.baseRejected',
  noCredential: 'core.pullRequest.noCredential',
} as const;
const LIFECYCLE_FAILURE_CODES = {
  notAuthenticated: 'core.pullRequest.notAuthenticated',
  notFound: 'core.pullRequest.notFound',
  noCredential: 'core.pullRequest.noCredential',
} as const;
const MAX_GITHUB_PAGE = 25;

function invalidId(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.pullRequest.invalidId',
    message: 'The identifier was not minted by this host.',
    retry: { kind: 'never' },
  });
}

function repositoryUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.pullRequest.repositoryUnavailable',
    message:
      "The repository record is gone, or its origin does not name the pull request's GitHub repository.",
    retry: { kind: 'after_refresh', resource: 'workspace-repository' },
  });
}

function invalidFilter(message: string, cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'invalid_argument',
      code: 'core.pullRequest.list.invalidFilter',
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

async function resolve(
  host: Pick<CorePullRequestHost, 'resolveRepository'>,
  repository: RecordedRepositoryRef,
  access: RecordedRepositoryAccess = 'read',
): Promise<GitHubRepositoryRef> {
  let github: GitHubRepositoryRef | null;
  try {
    github = await host.resolveRepository(repository, access);
  } catch (error) {
    throw new CanopyOperationError(
      {
        kind: 'internal',
        message: 'The host could not read the repository record.',
        retry: { kind: 'never' },
      },
      error,
    );
  }
  if (!github) throw repositoryUnavailable();
  return github;
}

function revisionOf(record: GitHubPullRequestRecord): number {
  return Date.parse(record.updatedAt);
}

function project(
  record: GitHubPullRequestRecord,
  ids: { pullRequestId: string; repositoryId: string },
): CorePullRequest {
  return {
    pullRequestId: ids.pullRequestId,
    integrationId: GITHUB_INTEGRATION_ID,
    repositoryId: ids.repositoryId,
    number: record.number,
    title: record.title,
    body: record.body,
    url: record.url,
    state: record.state,
    draft: record.draft,
    baseBranch: record.baseBranch,
    baseSha: record.baseSha,
    headBranch: record.headBranch,
    headSha: record.headSha,
    mergeable: record.mergeable,
    reviewDecision: record.reviewDecision,
    checks: record.checks.map((check) => ({ ...check })),
    reviewThreadCount: record.reviewThreadCount,
    unresolvedReviewThreadCount: record.unresolvedReviewThreadCount,
    commentCount: record.commentCount,
    updatedAt: record.updatedAt,
    revision: revisionOf(record),
  };
}

function pullRequestIds(
  repository: RecordedRepositoryRef,
  github: GitHubRepositoryRef,
  number: number,
): { pullRequestId: string; repositoryId: string } {
  const repositoryId = mintRepositoryId(repository);
  const pullRequestId = mintPullRequestId({ repository, github, number });
  if (repositoryId === null || pullRequestId === null)
    throw new CanopyOperationError({
      kind: 'internal',
      message: 'GitHub returned a pull request the host cannot identify.',
      retry: { kind: 'never' },
    });
  return { pullRequestId, repositoryId };
}

export function createCorePullRequestHandlers(
  host: CorePullRequestHost,
): CorePullRequestHandlers {
  const continuations = createContinuations();
  return {
    'core.pullRequest.mergeQueue.get': async (params, context) => {
      const [owner = '', repo = '', extra] = params.repository.split('/');
      if (
        extra !== undefined ||
        !isGitHubRepositoryName(owner.toLowerCase(), repo.toLowerCase()) ||
        params.baseBranch.startsWith('-') ||
        /[\s~^:?*[\\]/.test(params.baseBranch) ||
        params.baseBranch.includes('..')
      )
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'The merge queue reference is malformed.',
          retry: { kind: 'never' },
        });
      try {
        return await host.github.getMergeQueue(params, {
          signal: context.signal,
        });
      } catch (error) {
        throw gitHubFailure(error, FAILURE_CODES);
      }
    },
    'core.pullRequest.get': async ({ pullRequestId, refresh }, context) => {
      const identity = parsePullRequestId(pullRequestId);
      if (!identity) throw invalidId();
      const github = await resolve(host, identity.repository);
      if (!sameGitHubRepository(github, identity.github))
        throw repositoryUnavailable();
      let record: GitHubPullRequestRecord;
      try {
        record = await host.github.getPullRequest(
          { ...identity.github, number: identity.number },
          { refresh, signal: context.signal },
        );
      } catch (error) {
        throw gitHubFailure(error, FAILURE_CODES);
      }
      return project(record, {
        pullRequestId,
        repositoryId: pullRequestIds(
          identity.repository,
          identity.github,
          identity.number,
        ).repositoryId,
      });
    },
    'core.pullRequest.list': async (
      { integrationId, repositoryId, states, cursor, limit, query },
      context,
    ): Promise<CorePullRequestListResult> => {
      if (integrationId !== null && integrationId !== GITHUB_INTEGRATION_ID)
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          code: 'core.pullRequest.integrationUnavailable',
          message: 'The host serves pull requests through GitHub only.',
          retry: { kind: 'never' },
        });
      if (repositoryId === null)
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          code: 'core.pullRequest.list.scopeUnsupported',
          message: 'The host lists the pull requests of one repository.',
          retry: { kind: 'never' },
        });
      if (states.length === 0)
        throw invalidFilter('Select at least one pull request state.');
      const repository = parseRepositoryId(repositoryId);
      if (!repository) throw invalidId();
      const selected = CORE_PULL_REQUEST_STATES.filter((state) =>
        states.includes(state),
      );
      if (query !== undefined) {
        try {
          normalizePullRequestTitleQuery(query);
        } catch (error) {
          if (error instanceof PullRequestTitleQueryError)
            throw invalidFilter(error.message, error);
          throw error;
        }
        if (
          !host.searchPullRequests ||
          selected.length !== 1 ||
          selected[0] !== 'open' ||
          cursor !== null
        )
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            message:
              'The host supports title search of open pull requests without a cursor only.',
            retry: { kind: 'never' },
          });
        try {
          const { github, records } = await host.searchPullRequests(
            repository,
            query,
            Math.min(limit, 20),
            context.signal,
          );
          return {
            pullRequests: records.map((record) =>
              project(
                record,
                pullRequestIds(repository, github, record.number),
              ),
            ),
            nextCursor: null,
          };
        } catch (error) {
          if (error instanceof PullRequestTitleQueryError)
            throw invalidFilter(error.message, error);
          throw gitHubFailure(error, LIST_FAILURE_CODES);
        }
      }
      const github = await resolve(host, repository);
      const binding = JSON.stringify([
        repositoryId,
        selected,
        github.owner.toLowerCase(),
        github.repo.toLowerCase(),
      ]);
      const after =
        cursor === null ? null : continuations.read(cursor, binding);
      if (cursor !== null && (after === null || after === ''))
        throw invalidFilter(
          'The cursor was not minted by this host for these params.',
        );
      let page: Awaited<ReturnType<GitHubRequestHandle['listPullRequests']>>;
      try {
        page = await host.github.listPullRequests(
          github,
          { states: selected, first: Math.min(limit, MAX_GITHUB_PAGE), after },
          { signal: context.signal },
        );
      } catch (error) {
        throw gitHubFailure(error, LIST_FAILURE_CODES);
      }
      return {
        pullRequests: page.pullRequests.map((record) =>
          project(record, pullRequestIds(repository, github, record.number)),
        ),
        nextCursor:
          page.endCursor === null || page.endCursor === ''
            ? null
            : continuations.mint(page.endCursor, binding),
      };
    },
  };
}

function failure(
  kind: 'invalid_argument' | 'failed_precondition' | 'conflict' | 'cancelled',
  code: CorePullRequestWriteCode | null,
  message: string,
  resource?: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    ...(code === null ? {} : { code }),
    message,
    retry:
      resource === undefined
        ? { kind: 'never' }
        : { kind: 'after_refresh', resource },
  });
}

type CorePullRequestWriteCode =
  | 'core.pullRequest.create.invalidBranch'
  | 'core.pullRequest.create.headMissing'
  | 'core.pullRequest.create.headMismatch'
  | 'core.pullRequest.update.invalidPatch'
  | 'core.pullRequest.update.revisionConflict'
  | 'core.pullRequest.merge.headMismatch'
  | 'core.pullRequest.merge.revisionConflict'
  | 'core.pullRequest.merge.notMergeable'
  | 'core.pullRequest.merge.mergeQueueRequired'
  | 'core.pullRequest.close.revisionConflict'
  | 'core.pullRequest.reopen.revisionConflict'
  | 'core.pullRequest.notSent';

function integrationUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.pullRequest.integrationUnavailable',
    message: 'The host serves pull requests through GitHub only.',
    retry: { kind: 'never' },
  });
}

function notSent(): CanopyOperationError {
  return failure(
    'cancelled',
    'core.pullRequest.notSent',
    'The call was cancelled before GitHub was asked to change anything.',
  );
}

function idempotencyKeyOf(context: CanopyHandlerContext): string {
  const key = context.metadata.idempotencyKey;
  if (!key)
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'An idempotency key is required.',
      retry: { kind: 'never' },
    });
  return key;
}

export function isExpectedHead(actual: string, expected: string): boolean {
  const head = actual.toLowerCase();
  const want = expected.toLowerCase();
  return head === want || (want.length < 40 && head.startsWith(want));
}

function isBlank(value: string): boolean {
  return value.trim() === '';
}

function isGitHubRequestError(
  error: unknown,
  code: GitHubRequestError['code'],
): error is GitHubRequestError {
  return error instanceof GitHubRequestError && error.code === code;
}

export function createCorePullRequestInstructionHandlers(
  host: CorePullRequestHost,
  options: CorePullRequestHandlerOptions = {},
): CorePullRequestInstructionHandlers {
  const receipts =
    options.receipts ?? createPullRequestReceipts<PullRequestWriteReceipt>();

  const runKeyed = async (
    key: Parameters<typeof receipts.run>[0],
    fingerprint: string,
    repository: RecordedRepositoryRef,
    write: () => Promise<PullRequestWriteReceipt>,
  ): Promise<PullRequestWriteReceipt> => {
    let wrote = false;
    const written = await receipts.run(key, fingerprint, () => {
      wrote = true;
      return write();
    });
    if (!wrote) {
      const github = await resolve(host, repository, 'write');
      if (!sameGitHubRepository(github, written.github))
        throw repositoryUnavailable();
    }
    return written;
  };

  const projectWritten = async (
    repository: RecordedRepositoryRef,
    written: PullRequestWriteReceipt,
    context: CanopyHandlerContext,
  ): Promise<CorePullRequest> => {
    let record: GitHubPullRequestRecord;
    try {
      record = await host.github.getPullRequest(
        { ...written.github, number: written.number },
        { refresh: true, signal: context.signal },
      );
    } catch (error) {
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          code: 'core.pullRequest.projectionUnavailable',
          message:
            'GitHub applied the change, but the pull request could not be read.',
          retry: { kind: 'same_idempotency_key' },
        },
        error instanceof CanopyOperationError ? error.runtimeCause : error,
      );
    }
    return project(
      record,
      pullRequestIds(repository, written.github, written.number),
    );
  };

  const create = async (
    params: CorePullRequestCreateParams & {
      readonly title: string;
      readonly body: string;
    },
    repository: RecordedRepositoryRef,
    context: CanopyHandlerContext,
  ): Promise<PullRequestWriteReceipt> => {
    const github = await resolve(host, repository, 'write');
    let head: Awaited<ReturnType<GitHubRequestHandle['getBranchHead']>>;
    try {
      head = await host.github.getBranchHead(github, params.headBranch, {
        signal: context.signal,
      });
    } catch (error) {
      throw keyedGitHubFailure(error, CREATE_FAILURE_CODES);
    }
    if (head === null)
      throw failure(
        'failed_precondition',
        'core.pullRequest.create.headMissing',
        'GitHub has no such head branch.',
        'github-branch',
      );
    if (!isExpectedHead(head.sha, params.expectedHeadSha))
      throw failure(
        'conflict',
        'core.pullRequest.create.headMismatch',
        'The head branch is not at the expected commit.',
        'github-branch',
      );
    if (context.signal.aborted) throw notSent();
    let located: GitHubPullRequestLocator;
    let createdHere = false;
    try {
      located = await host.github.createPullRequest(github, {
        headBranch: params.headBranch,
        baseBranch: params.baseBranch,
        title: params.title,
        body: params.body,
        draft: params.draft,
      });
      createdHere = true;
    } catch (error) {
      if (!isGitHubRequestError(error, 'duplicate'))
        throw keyedGitHubFailure(error, CREATE_FAILURE_CODES);
      let existing: GitHubPullRequestLocator | null;
      try {
        existing = await host.github.findOpenPullRequest(
          github,
          params.headBranch,
          {},
        );
      } catch {
        existing = null;
      }
      if (existing === null)
        throw keyedGitHubFailure(error, CREATE_FAILURE_CODES);
      located = existing;
    }
    if (createdHere) return { github, number: located.number, created: true };
    return { github, number: located.number };
  };

  const update = async (
    params: CorePullRequestUpdateParams,
    identity: NonNullable<ReturnType<typeof parsePullRequestId>>,
    patch: GitHubPullRequestUpdateInput,
    context: CanopyHandlerContext,
  ): Promise<PullRequestWriteReceipt> => {
    const github = await resolve(host, identity.repository, 'write');
    if (!sameGitHubRepository(github, identity.github))
      throw repositoryUnavailable();
    const ref = { ...identity.github, number: identity.number };
    let current: GitHubPullRequestRecord;
    try {
      current = await host.github.getPullRequest(ref, {
        refresh: true,
        signal: context.signal,
      });
    } catch (error) {
      throw keyedGitHubFailure(error, UPDATE_FAILURE_CODES);
    }
    if (revisionOf(current) !== params.expectedRevision)
      throw failure(
        'conflict',
        'core.pullRequest.update.revisionConflict',
        'The pull request changed since the expected revision.',
        'pull-request',
      );
    if (context.signal.aborted) throw notSent();
    try {
      await host.github.updatePullRequest(ref, patch);
    } catch (error) {
      throw keyedGitHubFailure(error, UPDATE_FAILURE_CODES);
    }
    return { github: identity.github, number: identity.number };
  };

  return {
    'core.pullRequest.merge': async (params, context) => {
      const identity = parsePullRequestId(params.pullRequestId);
      if (!identity) throw invalidId();
      const verification: { record?: GitHubPullRequestRecord | null } = {};
      const written = await runKeyed(
        {
          principalId: context.caller.principalId,
          operation: 'core.pullRequest.merge',
          idempotencyKey: idempotencyKeyOf(context),
        },
        JSON.stringify([
          params.pullRequestId,
          params.expectedRevision,
          params.expectedHeadSha,
          params.strategy,
          params.expectedBaseBranch,
          params.expectedHeadBranch,
        ]),
        identity.repository,
        async () => {
          const github = await resolve(host, identity.repository, 'write');
          if (!sameGitHubRepository(github, identity.github))
            throw repositoryUnavailable();
          const ref = { ...identity.github, number: identity.number };
          let current: GitHubPullRequestRecord;
          try {
            current = await host.github.getPullRequest(ref, {
              refresh: true,
              signal: context.signal,
            });
          } catch (error) {
            throw keyedGitHubFailure(error, FAILURE_CODES);
          }
          if (
            current.headSha.toLowerCase() !==
            params.expectedHeadSha.toLowerCase()
          )
            throw failure(
              'conflict',
              'core.pullRequest.merge.headMismatch',
              'The pull request head changed.',
              'pull-request',
            );
          if (current.state === 'merged')
            return { github, number: identity.number };
          if (revisionOf(current) !== params.expectedRevision)
            throw failure(
              'conflict',
              'core.pullRequest.merge.revisionConflict',
              'The pull request changed since the expected revision.',
              'pull-request',
            );
          if (
            (params.expectedBaseBranch !== undefined &&
              current.baseBranch !== params.expectedBaseBranch) ||
            (params.expectedHeadBranch !== undefined &&
              current.headBranch !== params.expectedHeadBranch)
          )
            throw failure(
              'conflict',
              'core.pullRequest.merge.headMismatch',
              'The pull request branches changed.',
              'pull-request',
            );
          let policy: Awaited<
            ReturnType<GitHubRequestHandle['getMergePolicy']>
          >;
          try {
            policy = await host.github.getMergePolicy(ref, {
              signal: context.signal,
            });
          } catch (error) {
            throw keyedGitHubFailure(error, FAILURE_CODES);
          }
          if (policy.queueRequired)
            throw failure(
              'failed_precondition',
              'core.pullRequest.merge.mergeQueueRequired',
              'The base branch requires a merge queue.',
              'pull-request',
            );
          const strategy = params.strategy ?? policy.preferredStrategy;
          if (!policy.allowedStrategies.includes(strategy))
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'The repository does not allow that merge strategy.',
              retry: { kind: 'after_refresh', resource: 'pull-request' },
            });
          if (
            current.state !== 'open' ||
            current.draft ||
            current.mergeable !== 'mergeable' ||
            current.reviewDecision === 'changes_requested' ||
            current.reviewDecision === 'review_required' ||
            current.checks.some(
              (check) =>
                check.status !== 'completed' ||
                (check.conclusion !== 'success' &&
                  check.conclusion !== 'neutral' &&
                  check.conclusion !== 'skipped'),
            )
          )
            throw failure(
              'failed_precondition',
              'core.pullRequest.merge.notMergeable',
              'The pull request is not mergeable.',
              'pull-request',
            );
          const writable = await resolve(host, identity.repository, 'write');
          if (!sameGitHubRepository(writable, github))
            throw repositoryUnavailable();
          if (context.signal.aborted) throw notSent();
          try {
            const result = await host.github.mergePullRequest(
              ref,
              {
                expectedHeadSha: params.expectedHeadSha,
                strategy,
              },
              policy,
            );
            verification.record = result.projection;
          } catch (error) {
            if (
              isGitHubRequestError(error, 'head_mismatch') ||
              isGitHubRequestError(error, 'merge_queue_required') ||
              isGitHubRequestError(error, 'not_mergeable')
            ) {
              const code =
                error.code === 'head_mismatch'
                  ? 'core.pullRequest.merge.headMismatch'
                  : error.code === 'merge_queue_required'
                    ? 'core.pullRequest.merge.mergeQueueRequired'
                    : 'core.pullRequest.merge.notMergeable';
              throw new CanopyOperationError(
                {
                  kind:
                    error.code === 'head_mismatch'
                      ? 'conflict'
                      : 'failed_precondition',
                  code,
                  message:
                    error.code === 'head_mismatch'
                      ? 'The pull request head changed.'
                      : 'GitHub refused the direct merge.',
                  retry: { kind: 'after_refresh', resource: 'pull-request' },
                },
                error.cause,
              );
            }
            throw keyedGitHubFailure(error, FAILURE_CODES);
          }
          return { github, number: identity.number };
        },
      );
      if (verification.record === null)
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.pullRequest.projectionUnavailable',
          message:
            'GitHub applied the merge, but the pull request could not be read.',
          retry: { kind: 'same_idempotency_key' },
        });
      const merged =
        verification.record === undefined
          ? await projectWritten(identity.repository, written, context)
          : project(
              verification.record,
              pullRequestIds(
                identity.repository,
                written.github,
                written.number,
              ),
            );
      if (
        merged.state !== 'merged' ||
        merged.headSha.toLowerCase() !== params.expectedHeadSha.toLowerCase()
      )
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.pullRequest.projectionUnavailable',
          message:
            'GitHub applied the merge, but its merged projection is not available yet.',
          retry: { kind: 'same_idempotency_key' },
        });
      return merged;
    },
    'core.pullRequest.create': async (params, context) => {
      if (params.integrationId !== GITHUB_INTEGRATION_ID)
        throw integrationUnavailable();
      const { title } = params;
      if (title === undefined)
        throw canopyCapabilityUnavailableError(
          "This core opens a pull request with the caller's title only.",
        );
      const repository = parseRepositoryId(params.repositoryId);
      if (!repository) throw invalidId();
      if (isBlank(params.headBranch) || isBlank(params.baseBranch))
        throw failure(
          'invalid_argument',
          'core.pullRequest.create.invalidBranch',
          'Name a head and a base branch.',
        );
      const written = await runKeyed(
        {
          principalId: context.caller.principalId,
          operation: 'core.pullRequest.create',
          idempotencyKey: idempotencyKeyOf(context),
        },
        JSON.stringify([
          params.integrationId,
          params.repositoryId,
          params.title,
          params.body,
          params.baseBranch,
          params.headBranch,
          params.expectedHeadSha,
          params.draft,
        ]),
        repository,
        () =>
          create(
            { ...params, title, body: params.body ?? '' },
            repository,
            context,
          ),
      );
      if (written.created === true)
        return {
          ...(await projectWritten(repository, written, context)),
          created: true,
        };
      return projectWritten(repository, written, context);
    },
    'core.pullRequest.update': async (params, context) => {
      const identity = parsePullRequestId(params.pullRequestId);
      if (!identity) throw invalidId();
      const { title, body, baseBranch, draft } = params.patch;
      if (
        (title === null &&
          body === null &&
          baseBranch === null &&
          draft === null) ||
        (title !== null && isBlank(title)) ||
        (baseBranch !== null &&
          (isBlank(baseBranch) || baseBranch.trim() === 'HEAD'))
      )
        throw failure(
          'invalid_argument',
          'core.pullRequest.update.invalidPatch',
          'The patch changes nothing, or names a blank title or an invalid base branch.',
        );
      if (draft !== null)
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          code: 'core.pullRequest.update.draftUnsupported',
          message: 'This host cannot change draft status.',
          retry: { kind: 'never' },
        });
      const patch: GitHubPullRequestUpdateInput = {
        ...(title === null ? {} : { title }),
        ...(body === null ? {} : { body }),
        ...(baseBranch === null ? {} : { baseBranch }),
      };
      const written = await runKeyed(
        {
          principalId: context.caller.principalId,
          operation: 'core.pullRequest.update',
          idempotencyKey: idempotencyKeyOf(context),
        },
        JSON.stringify([
          params.pullRequestId,
          params.expectedRevision,
          title,
          body,
          baseBranch,
          draft,
        ]),
        identity.repository,
        () => update(params, identity, patch, context),
      );
      return projectWritten(identity.repository, written, context);
    },
    'core.pullRequest.close': async (params, context) => {
      const identity = parsePullRequestId(params.pullRequestId);
      if (!identity) throw invalidId();
      const written = await runKeyed(
        {
          principalId: context.caller.principalId,
          operation: 'core.pullRequest.close',
          idempotencyKey: idempotencyKeyOf(context),
        },
        JSON.stringify([params.pullRequestId, params.expectedRevision]),
        identity.repository,
        async () => {
          const github = await resolve(host, identity.repository, 'write');
          if (!sameGitHubRepository(github, identity.github))
            throw repositoryUnavailable();
          const ref = { ...identity.github, number: identity.number };
          let current: GitHubPullRequestRecord;
          try {
            current = await host.github.getPullRequest(ref, {
              refresh: true,
              signal: context.signal,
            });
          } catch (error) {
            throw gitHubFailure(error, LIFECYCLE_FAILURE_CODES);
          }
          if (revisionOf(current) !== params.expectedRevision)
            throw failure(
              'conflict',
              'core.pullRequest.close.revisionConflict',
              'The pull request changed since the expected revision.',
              'pull-request',
            );
          if (context.signal.aborted) throw notSent();
          try {
            await host.github.closePullRequest(ref);
          } catch (error) {
            throw keyedGitHubFailure(error, LIFECYCLE_FAILURE_CODES);
          }
          return { github: identity.github, number: identity.number };
        },
      );
      return projectWritten(identity.repository, written, context);
    },
    'core.pullRequest.reopen': async (params, context) => {
      const identity = parsePullRequestId(params.pullRequestId);
      if (!identity) throw invalidId();
      const written = await runKeyed(
        {
          principalId: context.caller.principalId,
          operation: 'core.pullRequest.reopen',
          idempotencyKey: idempotencyKeyOf(context),
        },
        JSON.stringify([params.pullRequestId, params.expectedRevision]),
        identity.repository,
        async () => {
          const github = await resolve(host, identity.repository, 'write');
          if (!sameGitHubRepository(github, identity.github))
            throw repositoryUnavailable();
          const ref = { ...identity.github, number: identity.number };
          let current: GitHubPullRequestRecord;
          try {
            current = await host.github.getPullRequest(ref, {
              refresh: true,
              signal: context.signal,
            });
          } catch (error) {
            throw gitHubFailure(error, LIFECYCLE_FAILURE_CODES);
          }
          if (revisionOf(current) !== params.expectedRevision)
            throw failure(
              'conflict',
              'core.pullRequest.reopen.revisionConflict',
              'The pull request changed since the expected revision.',
              'pull-request',
            );
          if (context.signal.aborted) throw notSent();
          try {
            await host.github.reopenPullRequest(ref);
          } catch (error) {
            throw keyedGitHubFailure(error, LIFECYCLE_FAILURE_CODES);
          }
          return { github: identity.github, number: identity.number };
        },
      );
      return projectWritten(identity.repository, written, context);
    },
    'core.pullRequest.labels.replace': async (params, context) => {
      const identity = parsePullRequestId(params.pullRequestId);
      if (!identity) throw invalidId();
      const written = await runKeyed(
        {
          principalId: context.caller.principalId,
          operation: 'core.pullRequest.labels.replace',
          idempotencyKey: idempotencyKeyOf(context),
        },
        JSON.stringify([params.pullRequestId, params.labels]),
        identity.repository,
        async () => {
          const github = await resolve(host, identity.repository, 'write');
          if (!sameGitHubRepository(github, identity.github))
            throw repositoryUnavailable();
          const ref = { ...identity.github, number: identity.number };
          if (context.signal.aborted) throw notSent();
          try {
            await host.github.replacePullRequestLabels(ref, params.labels);
          } catch (error) {
            throw keyedGitHubFailure(error, LIFECYCLE_FAILURE_CODES);
          }
          return { github: identity.github, number: identity.number };
        },
      );
      return projectWritten(identity.repository, written, context);
    },
    'core.pullRequest.reviewers.request': async (params, context) => {
      const identity = parsePullRequestId(params.pullRequestId);
      if (!identity) throw invalidId();
      const written = await runKeyed(
        {
          principalId: context.caller.principalId,
          operation: 'core.pullRequest.reviewers.request',
          idempotencyKey: idempotencyKeyOf(context),
        },
        JSON.stringify([params.pullRequestId, params.reviewers]),
        identity.repository,
        async () => {
          const github = await resolve(host, identity.repository, 'write');
          if (!sameGitHubRepository(github, identity.github))
            throw repositoryUnavailable();
          const ref = { ...identity.github, number: identity.number };
          if (context.signal.aborted) throw notSent();
          try {
            await host.github.requestPullRequestReviewers(
              ref,
              params.reviewers,
            );
          } catch (error) {
            throw keyedGitHubFailure(error, LIFECYCLE_FAILURE_CODES);
          }
          return { github: identity.github, number: identity.number };
        },
      );
      return projectWritten(identity.repository, written, context);
    },
  };
}

export {
  invalidFilter as invalidPullRequestFilter,
  invalidId as invalidPullRequestIdentifier,
  repositoryUnavailable as pullRequestRepositoryUnavailable,
  resolve as resolveRecordedGitHubRepository,
};
