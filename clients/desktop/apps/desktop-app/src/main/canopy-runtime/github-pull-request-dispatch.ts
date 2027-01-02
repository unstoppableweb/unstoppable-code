import type {
  GitHubMergeQueueRequest,
  GitHubMergeQueueResponse,
} from '@canopy/desktop-shared/types/github';
import type {
  GetRepoSlugRequest,
  GetRepoSlugResponse,
  GitHubRepoSummary,
  ListPullRequestsRequest,
  ListPullRequestsResponse,
  SearchPullRequestsRequest,
  SearchPullRequestsResponse,
  ResolvePullRequestRequest,
  ResolvePullRequestResponse,
} from '@canopy/desktop-shared/types';
import {
  CORE_PULL_REQUEST_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { GitHubBrokerError } from '@canopy/core-runtime/node/github/broker/errors';
import {
  mintPullRequestId,
  mintRepositoryId,
  type RecordedRepositoryRef,
} from '@canopy/core-runtime/node/github/pull-request-ids';
import {
  getCachedRepoSlug,
  getRepoSlugForRepoPath,
  repoSlugOfRemoteOrigin,
  repoSlugOfRemoteUrl,
} from '../lib/github-repo-slug';
import {
  bindPullRequestReference,
  parsePullRequestReferenceForResolver,
  pullRequestResolution,
} from '../lib/github-pr-resolver';
import { readPullRequestsOnDaemon } from '../lib/daemon-pull-request-route';
import { validateGitHubMergeQueueRequest } from '../lib/github-merge-queue-read-model';
import { validateAbsolutePath } from '../lib/validation';
import { findRecordedRepository } from '../lib/workspace-recorded-repo';
import type { CorePullRequestDispatcher } from './core-pull-request-adapter';
import { readGitHubRepositoriesInDaemon } from './daemon-github-repositories-route';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { daemonWorktreeReadUnavailable } from './electron-daemon-worktree-access';
import type { WorkerGitDispatcher } from './worker-git-adapter';
import {
  readRepositoryRemoteUrl,
  readRoutedRepositoryRemote,
  type GitReadRouteRequest,
} from './worker-git-dispatch';

export type GitHubPullRequestIpcDispatcher = CorePullRequestDispatcher &
  WorkerGitDispatcher;

export type LazyCaller = () => CanopyCallerDescriptor;

export function withGrant(
  caller: CanopyCallerDescriptor,
  grant: CanopyCallerDescriptor['grants'][number],
): CanopyCallerDescriptor {
  return { ...caller, grants: [grant] };
}

export function hostError(error: unknown): unknown {
  return error instanceof CanopyOperationError &&
    error.runtimeCause !== undefined
    ? error.runtimeCause
    : error;
}

const SIGNED_OUT =
  'No GitHub token is available. Configure a PAT or sign in with the GitHub CLI.';

function pickerFailure(error: unknown, noOrigin?: string): unknown {
  if (!(error instanceof CanopyOperationError)) return error;
  const { code, kind, message, retry } = error.payload;
  switch (code) {
    case 'core.pullRequest.noCredential':
      return new GitHubBrokerError('not_authenticated', SIGNED_OUT, {
        cause: error,
      });
    case 'core.pullRequest.notAuthenticated':
      return new GitHubBrokerError('not_authenticated', message, {
        cause: error,
      });
    case 'core.pullRequest.repositoryUnavailable':
      return noOrigin === undefined ? error : new Error(noOrigin);
  }
  switch (kind) {
    case 'invalid_argument':
      return new Error(message);
    case 'not_found':
      return new GitHubBrokerError('not_found', message, { cause: error });
    case 'deadline_exceeded':
      return new GitHubBrokerError('timeout', message, { cause: error });
    case 'resource_exhausted':
      return new GitHubBrokerError('rate_limited', message, {
        cause: error,
        ...(retry.kind === 'same_request' && retry.delayMs !== undefined
          ? { retryAt: Date.now() + retry.delayMs }
          : {}),
      });
    default:
      return error;
  }
}

async function readPicker<T>(
  operation: 'core.pullRequest.picker.list' | 'core.pullRequest.picker.resolve',
  read: (session: ElectronDaemonClient) => Promise<T>,
  noOrigin?: string,
): Promise<T> {
  try {
    return await readPullRequestsOnDaemon((session) => {
      if (!session.manifest.has('operations', operation))
        throw daemonWorktreeReadUnavailable();
      return read(session);
    });
  } catch (error) {
    throw pickerFailure(error, noOrigin);
  }
}

function unrecordedRepository(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.pullRequest.repositoryUnavailable',
    message:
      'This repository is not part of a project, so its pull requests cannot be read.',
    retry: { kind: 'after_refresh', resource: 'workspace-repository' },
  });
}

async function recordedRepository(repoPath: string): Promise<{
  repository: RecordedRepositoryRef;
  repositoryId: string;
}> {
  const recorded = await findRecordedRepository(repoPath).catch(() => {
    throw daemonWorktreeReadUnavailable();
  });
  if (!recorded) throw unrecordedRepository();
  const repository: RecordedRepositoryRef = {
    workspaceId: recorded.workspaceId,
    ...(recorded.repoId === undefined ? {} : { repoId: recorded.repoId }),
  };
  const repositoryId = mintRepositoryId(repository);
  if (repositoryId === null) throw unrecordedRepository();
  return { repository, repositoryId };
}

export async function listPullRequestsForIpc(
  resolveCaller: LazyCaller,
  request: ListPullRequestsRequest,
): Promise<ListPullRequestsResponse> {
  validateAbsolutePath(request.repoPath, 'repoPath');
  resolveCaller();
  const { repositoryId } = await recordedRepository(request.repoPath);
  return readPicker(
    'core.pullRequest.picker.list',
    (session) =>
      session.query('core.pullRequest.picker.list', { repositoryId }),
    'This repository has no GitHub origin remote, so pull requests cannot be listed.',
  );
}

export async function searchPullRequestsForIpc(
  resolveCaller: LazyCaller,
  request: SearchPullRequestsRequest,
): Promise<SearchPullRequestsResponse> {
  resolveCaller();
  const { repositoryId } = await recordedRepository(request.repoPath);
  return readPicker(
    'core.pullRequest.picker.list',
    (session) =>
      session.query('core.pullRequest.picker.list', {
        repositoryId,
        query: request.query.trim(),
      }),
    'This repository has no GitHub origin remote, so pull requests cannot be searched.',
  );
}

export async function resolvePullRequestForIpc(
  dispatcher: GitHubPullRequestIpcDispatcher,
  resolveCaller: LazyCaller,
  request: ResolvePullRequestRequest,
  routing?: GitReadRouteRequest,
): Promise<ResolvePullRequestResponse> {
  validateAbsolutePath(request.repoPath, 'repoPath');
  const parsed = parsePullRequestReferenceForResolver(request.reference);
  const caller = resolveCaller();
  const { repository } = await recordedRepository(request.repoPath);
  const { remoteUrl } = await readRepositoryRemoteUrl(
    dispatcher,
    caller,
    request.repoPath,
    routing,
  );
  const ref = bindPullRequestReference(parsed, remoteUrl);
  const pullRequestId = mintPullRequestId({
    repository,
    github: { owner: ref.owner, repo: ref.repo },
    number: ref.number,
  });
  if (pullRequestId === null)
    throw new GitHubBrokerError(
      'invalid_response',
      'GitHub pull request request was malformed.',
    );
  return pullRequestResolution(
    await readPicker('core.pullRequest.picker.resolve', (session) =>
      session.query('core.pullRequest.picker.resolve', { pullRequestId }),
    ),
    ref,
  );
}

export async function getRepoSlugForIpc(
  dispatcher: GitHubPullRequestIpcDispatcher,
  resolveCaller: LazyCaller,
  request: GetRepoSlugRequest,
  routing?: GitReadRouteRequest,
): Promise<GetRepoSlugResponse> {
  validateAbsolutePath(request.repoPath, 'repoPath');
  const remoteUrl = async (repoPath: string): Promise<string | null> =>
    (
      await readRepositoryRemoteUrl(
        dispatcher,
        resolveCaller(),
        repoPath,
        undefined,
        true,
      )
    ).remoteUrl;
  const fresh = request.fresh === true;
  try {
    if (!routing)
      return await getRepoSlugForRepoPath(request.repoPath, remoteUrl, fresh);
    return await getCachedRepoSlug(
      request.repoPath,
      async (repoPath) => {
        const routed = await readRoutedRepositoryRemote(
          resolveCaller(),
          repoPath,
          routing,
        );
        const local =
          routed?.origin.state === 'configured' &&
          routed.origin.endpoint.kind === 'local';
        return routed === null || local
          ? repoSlugOfRemoteUrl(await remoteUrl(repoPath))
          : repoSlugOfRemoteOrigin(routed.origin);
      },
      fresh,
    );
  } catch (error) {
    if (request.failWhenUnreadable) throw hostError(error);
    return null;
  }
}

export async function listUserReposForIpc(): Promise<GitHubRepoSummary[]> {
  try {
    return (await readGitHubRepositoriesInDaemon()).repos;
  } catch (error) {
    throw hostError(error);
  }
}

export async function getMergeQueueForIpc(
  dispatcher: CorePullRequestDispatcher,
  resolveCaller: LazyCaller,
  request: GitHubMergeQueueRequest,
): Promise<GitHubMergeQueueResponse> {
  validateGitHubMergeQueueRequest(request);
  try {
    return await dispatcher.query(
      'core.pullRequest.mergeQueue.get',
      { repository: request.repository, baseBranch: request.baseBranch },
      { caller: withGrant(resolveCaller(), CORE_PULL_REQUEST_GRANTS.read) },
    );
  } catch (error) {
    throw hostError(error);
  }
}
