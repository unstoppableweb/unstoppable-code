import {
  GitHubRequestError,
  type GitHubCredentialDescription,
  type GitHubPullRequestRecord,
  type GitHubRequestErrorCode,
  type GitHubRequestHandle,
} from '@canopy/core-runtime/node/github';
import {
  createDaemonGitHubBroker,
  type DaemonGitHubBroker,
  type GitHubReadDocuments,
  type GitHubReadOperation,
  type GitHubReadTransport,
} from '@canopy/core-runtime/node/github/daemon-github-broker';
import {
  GitHubBrokerCredentialResetError,
  isGitHubBrokerError,
  setGitHubBrokerProvider,
} from '@canopy/desktop-shared/node/github/broker-host';
import {
  GITHUB_PULL_REQUEST_READ_DOCUMENTS,
  listGitHubPullRequestProjections,
  readGitHubPullRequestProjection,
  type GitHubPullRequestProjection,
} from '@canopy/desktop-shared/node/github/github-pr-read-model';
import {
  GITHUB_MERGE_QUEUE_READ_DOCUMENT,
  getGitHubMergeQueue,
} from '@canopy/desktop-shared/node/github/merge-queue-read-model';

/**
 * The GitHub queries the daemon's read lease serves, by operation: the
 * documents pull request get, list and mergeQueue get send, and no other.
 */
export const DAEMON_GITHUB_READ_DOCUMENTS: GitHubReadDocuments = Object.freeze({
  'core.pullRequest.get': GITHUB_PULL_REQUEST_READ_DOCUMENTS.get,
  'core.pullRequest.list': GITHUB_PULL_REQUEST_READ_DOCUMENTS.list,
  'core.pullRequest.mergeQueue.get': Object.freeze([
    GITHUB_MERGE_QUEUE_READ_DOCUMENT,
  ]),
});

/** The daemon's GitHub read broker, bound to the documents above. */
export function createDaemonGitHubReadBroker(options: {
  readonly transport: GitHubReadTransport;
  readonly log: (message: string) => void;
}): DaemonGitHubBroker {
  return createDaemonGitHubBroker({
    ...options,
    documents: DAEMON_GITHUB_READ_DOCUMENTS,
  });
}

const BROKER_CODES: Readonly<Record<string, GitHubRequestErrorCode>> = {
  not_authenticated: 'not_authenticated',
  credential_reset: 'not_authenticated',
  not_found: 'not_found',
  permission_denied: 'not_found',
  rate_limited: 'rate_limited',
  timeout: 'timeout',
  cancelled: 'cancelled',
  shutdown: 'unavailable',
  network: 'unavailable',
  server_error: 'unavailable',
  invalid_response: 'invalid_response',
};

function asRequestError(error: unknown): unknown {
  if (error instanceof GitHubRequestError) return error;
  if (error instanceof GitHubBrokerCredentialResetError)
    return new GitHubRequestError('not_authenticated', error.message, {
      cause: error,
    });
  if (!isGitHubBrokerError(error)) return error;
  const code = BROKER_CODES[error.code] ?? 'unavailable';
  const retryAfterMs =
    code === 'rate_limited' && error.retryAt !== undefined
      ? Math.max(0, error.retryAt - Date.now())
      : undefined;
  return new GitHubRequestError(code, error.message, {
    cause: error,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
}

async function translated<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw asRequestError(error);
  }
}

function toRecord(
  projection: GitHubPullRequestProjection,
): GitHubPullRequestRecord {
  const { view, detail } = projection;
  return {
    number: view.ref.number,
    url: view.url,
    state: view.state,
    draft: view.isDraft,
    headBranch: view.headBranch,
    headSha: view.headSha,
    baseBranch: view.baseBranch,
    mergeable: view.mergeable,
    reviewDecision: view.reviewDecision ?? 'none',
    title: detail.title,
    body: detail.body,
    baseSha: detail.baseSha,
    updatedAt: detail.updatedAt,
    commentCount: detail.commentCount,
    checks: [...detail.checks],
    reviewThreadCount: detail.reviewThreadCount,
    unresolvedReviewThreadCount: detail.unresolvedReviewThreadCount,
  };
}

function readsOnly(): Promise<never> {
  return Promise.reject(
    new GitHubRequestError(
      'unavailable',
      'The daemon serves pull request reads only.',
    ),
  );
}

/**
 * CAN-4109: the daemon answers pull request reads with desktop-shared's read
 * model and merge queue read, under the scoped lint exception for this file
 * and the daemon-desktop-shared-closure ratchet. Writes stay in Electron main.
 */
export function createDaemonGitHubRequestHandle(options: {
  broker: DaemonGitHubBroker;
  describe: () => Promise<GitHubCredentialDescription>;
}): GitHubRequestHandle {
  setGitHubBrokerProvider(() => options.broker.current());
  const dispatched = <T>(
    operation: GitHubReadOperation,
    read: () => Promise<T>,
  ): Promise<T> => translated(() => options.broker.dispatch(operation, read));
  return {
    describe: options.describe,
    getMergeQueue: (params) =>
      dispatched('core.pullRequest.mergeQueue.get', () =>
        getGitHubMergeQueue(params),
      ),
    getPullRequest: (ref, readOptions) =>
      dispatched('core.pullRequest.get', async () =>
        toRecord(
          await readGitHubPullRequestProjection(ref, {
            refresh: readOptions.refresh,
            caller: 'daemon-pull-request-get',
            ...(readOptions.signal ? { signal: readOptions.signal } : {}),
          }),
        ),
      ),
    listPullRequests: (repository, page, callOptions) =>
      dispatched('core.pullRequest.list', async () => {
        const listed = await listGitHubPullRequestProjections(
          repository,
          { states: page.states, first: page.first, after: page.after },
          {
            caller: 'daemon-pull-request-list',
            ...(callOptions.signal ? { signal: callOptions.signal } : {}),
          },
        );
        return {
          pullRequests: listed.pullRequests.map(toRecord),
          endCursor: listed.endCursor,
        };
      }),
    getMergePolicy: readsOnly,
    mergePullRequest: readsOnly,
    listRepositories: readsOnly,
    getBranchHead: readsOnly,
    createPullRequest: readsOnly,
    findOpenPullRequest: readsOnly,
    updatePullRequest: readsOnly,
  };
}
