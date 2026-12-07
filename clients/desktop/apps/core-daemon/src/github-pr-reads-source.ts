import {
  GitHubRequestError,
  type GitHubCredentialDescription,
  type GitHubMergeResult,
  type GitHubPullRequestRecord,
  type GitHubRepositoryRef,
  type GitHubRequestErrorCode,
  type GitHubRequestHandle,
} from '@canopy/core-runtime/node/github';
import type { RuntimeModule } from '@canopy/core-runtime';
import type { GitHubCredentialLeasePort } from '@canopy/core-runtime/node/git';
import type { GitHubCredentialAuthority } from '@canopy/core-runtime/node/vault';
import {
  createDaemonPullRequestHost,
  createRecordedGitHubRepositories,
} from '@canopy/core-runtime/node/github/daemon-pull-request-host';
import { createCorePullRequestModule } from '@canopy/core-runtime/node/github/pull-request-read-module';
import {
  createDaemonGitHubBroker,
  type DaemonGitHubBroker,
  type GitHubReadDocuments,
  type GitHubReadOperation,
  type GitHubReadTransport,
} from '@canopy/core-runtime/node/github/daemon-github-broker';
import { normalizeGitHubHeaders } from '@canopy/core-runtime/node/github/broker/rate-limit';
import {
  GitHubBrokerCredentialResetError,
  isGitHubBrokerError,
  setGitHubBrokerProvider,
} from '@canopy/desktop-shared/node/github/broker-host';
import {
  GITHUB_PULL_REQUEST_READ_DOCUMENTS,
  invalidateGitHubPullRequest,
  listGitHubPullRequestProjections,
  readGitHubPullRequestProjection,
  resetGitHubPullRequestReadModel,
  type GitHubPullRequestProjection,
} from '@canopy/desktop-shared/node/github/github-pr-read-model';
import {
  GITHUB_MERGE_QUEUE_READ_DOCUMENT,
  getGitHubMergeQueue,
  resetGitHubMergeQueueReadModel,
} from '@canopy/desktop-shared/node/github/merge-queue-read-model';
import type { GitHubClient } from '@canopy/desktop-shared/node/github/pull-request-client';
import {
  classifyPrMergeError,
  mergePrForRemote,
  readGitHubPullRequestMergePolicy,
} from '@canopy/desktop-shared/node/github/pull-request-merge';
import {
  isDuplicatePrError,
  isPrBaseBranchCreationError,
} from '@canopy/desktop-shared/node/github/pull-request-rejections';
import {
  createGitHubPullRequestWriteClient,
  type GitHubPullRequestWriteOperation,
} from '@canopy/desktop-shared/node/github/pull-request-write-client';
import {
  createGitHubPullRequest,
  findOpenGitHubPullRequestForBranch,
  readGitHubBranchHead,
  updateGitHubPullRequest,
} from '@canopy/desktop-shared/node/github/pull-request-writes';
import { createDaemonGitHubReadTransport } from './github-read-transport';

/**
 * The GitHub queries the daemon's leases serve, by operation: the documents
 * pull request get, list and mergeQueue get send, the verification read a
 * merge makes, and no other. Create and update read nothing in GraphQL: their
 * fresh reads are pull request gets of their own.
 */
export const DAEMON_GITHUB_READ_DOCUMENTS: GitHubReadDocuments = Object.freeze({
  'core.pullRequest.get': GITHUB_PULL_REQUEST_READ_DOCUMENTS.get,
  'core.pullRequest.list': GITHUB_PULL_REQUEST_READ_DOCUMENTS.list,
  'core.pullRequest.mergeQueue.get': Object.freeze([
    GITHUB_MERGE_QUEUE_READ_DOCUMENT,
  ]),
  'core.pullRequest.create': Object.freeze([]),
  'core.pullRequest.update': Object.freeze([]),
  'core.pullRequest.merge': GITHUB_PULL_REQUEST_READ_DOCUMENTS.get,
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

/** Exactly `owner/repo`: the one shape the merge queue's repository may take. */
const REPOSITORY = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/;

/** A GitHub refusal of a write, typed; the GitHub error stays its cause. */
function writeRejection(error: unknown, duplicate: boolean): unknown {
  if (duplicate && isDuplicatePrError(error))
    return new GitHubRequestError(
      'duplicate',
      'GitHub reports an open pull request for the head branch.',
      { cause: error },
    );
  if (isPrBaseBranchCreationError(error))
    return new GitHubRequestError(
      'base_rejected',
      'GitHub refused the base branch.',
      { cause: error },
    );
  return error;
}

function responseStatus(value: unknown): number {
  return typeof value === 'object' &&
    value !== null &&
    'status' in value &&
    typeof value.status === 'number'
    ? value.status
    : 200;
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
 * and the daemon-desktop-shared-closure ratchet. It serves create, update and
 * merge through desktop-shared's writer over the write client (E1); refresh,
 * alignBase and the review writes stay in Electron main.
 */
export function createDaemonGitHubRequestHandle(options: {
  broker: DaemonGitHubBroker;
  describe: () => Promise<GitHubCredentialDescription>;
  /** Whether a recorded workspace's origin names the repository. */
  isRecordedRepository: (ref: GitHubRepositoryRef) => Promise<boolean>;
  /**
   * Changes whenever the GitHub credential is set, replaced or removed; `null`
   * when there is none. Never the credential itself.
   */
  credentialEpoch: () => Promise<string | null>;
}): GitHubRequestHandle {
  setGitHubBrokerProvider(() => options.broker.current());
  // A cached read is answered without a lease, so nothing read under another
  // credential may be served: a changed or absent credential drops it all.
  let servedEpoch: string | null = null;
  const forgetOtherCredentials = async (): Promise<void> => {
    let epoch: string | null;
    try {
      epoch = await options.credentialEpoch();
    } catch {
      epoch = null;
    }
    if (epoch === null || epoch !== servedEpoch) {
      resetGitHubPullRequestReadModel();
      resetGitHubMergeQueueReadModel();
    }
    servedEpoch = epoch;
  };
  const dispatched = async <T>(
    operation: GitHubReadOperation,
    read: () => Promise<T>,
  ): Promise<T> => {
    await forgetOtherCredentials();
    return translated(() => options.broker.dispatch(operation, read));
  };
  /**
   * The shared writer's client for one write (E1): each call it makes is one
   * of the write client's fixed requests, sent through this dispatch's broker
   * under the dispatch's own `github-api-write` lease.
   */
  const writeClient = (
    operation: GitHubPullRequestWriteOperation,
  ): GitHubClient => ({
    async enqueue(fn, priority = 'normal', call = {}) {
      const result = await options.broker.current().execute(
        async (client) => {
          const value = await fn(
            createGitHubPullRequestWriteClient({
              operation,
              send: async (request) => {
                const response = await client.send(request);
                return {
                  status: response.status,
                  headers: normalizeGitHubHeaders(response.headers),
                  data: response.data,
                };
              },
            }),
          );
          return { status: responseStatus(value), data: value };
        },
        {
          priority: priority === 'high' ? 'interactive' : 'background',
          // Fail closed: a call that names neither is a write, never retried.
          operation: call.operation ?? 'mutation',
          idempotency: call.idempotency ?? 'unsafe',
          timeoutMs: 30_000,
          caller: operation,
          ...(call.signal ? { signal: call.signal } : {}),
          ...(call.resource ? { resource: call.resource } : {}),
        },
      );
      return result.data;
    },
  });
  return {
    describe: options.describe,
    // The merge queue names its repository itself: the daemon reads only one
    // a recorded workspace's origin names, the reach get and list have, and
    // refuses any other before a lease is minted.
    getMergeQueue: async (params) => {
      const parsed = REPOSITORY.exec(params.repository);
      const ref = parsed
        ? { owner: parsed[1] ?? '', repo: parsed[2] ?? '' }
        : null;
      if (ref === null || !(await options.isRecordedRepository(ref)))
        throw new GitHubRequestError(
          'not_found',
          'The daemon reads the merge queue only of a repository recorded in a workspace.',
        );
      const repository = `${ref.owner}/${ref.repo}`;
      return dispatched('core.pullRequest.mergeQueue.get', () =>
        getGitHubMergeQueue({ ...params, repository }),
      );
    },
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
    getMergePolicy: (ref) =>
      dispatched('core.pullRequest.merge', () =>
        readGitHubPullRequestMergePolicy(
          ref,
          writeClient('core.pullRequest.merge'),
        ),
      ),
    mergePullRequest: (ref, input, policy) =>
      dispatched(
        'core.pullRequest.merge',
        async (): Promise<GitHubMergeResult> => {
          let projection: GitHubPullRequestRecord | null | undefined;
          try {
            const result = await mergePrForRemote(
              ref,
              ref.number,
              input.expectedHeadSha,
              {
                strategy: input.strategy,
                allowEnqueue: false,
                policy,
                verify: async () => {
                  invalidateGitHubPullRequest(ref);
                  try {
                    projection = toRecord(
                      await readGitHubPullRequestProjection(ref, {
                        refresh: true,
                        caller: 'daemon-pull-request-merge',
                      }),
                    );
                    return projection.state === 'merged' ? true : null;
                  } catch {
                    // As Electron main does: the writer's own verification read decides.
                    projection = null;
                    return null;
                  }
                },
              },
              writeClient('core.pullRequest.merge'),
            );
            return {
              ...result,
              ...(projection === undefined ? {} : { projection }),
            };
          } catch (error) {
            if (
              error instanceof Error &&
              error.message ===
                'Cannot retry the pull request merge because the PR head commit changed.'
            )
              throw new GitHubRequestError(
                'head_mismatch',
                'The pull request head changed.',
                { cause: error },
              );
            if (classifyPrMergeError(error) !== null)
              throw new GitHubRequestError(
                'not_mergeable',
                'GitHub refused the merge.',
                { cause: error },
              );
            throw error;
          } finally {
            invalidateGitHubPullRequest(ref);
          }
        },
      ),
    listRepositories: readsOnly,
    getBranchHead: (repository, branch, callOptions) =>
      dispatched('core.pullRequest.create', async () => {
        const sha = await readGitHubBranchHead(
          repository,
          branch,
          writeClient('core.pullRequest.create'),
          callOptions.signal,
        );
        return sha === null ? null : { sha };
      }),
    // The writes take no signal: a sent GitHub mutation is never aborted.
    createPullRequest: (repository, input) =>
      dispatched('core.pullRequest.create', async () => {
        try {
          return await createGitHubPullRequest(
            repository,
            {
              title: input.title,
              body: input.body,
              head: input.headBranch,
              base: input.baseBranch,
              draft: input.draft,
            },
            writeClient('core.pullRequest.create'),
          );
        } catch (error) {
          throw writeRejection(error, true);
        }
      }),
    findOpenPullRequest: (repository, headBranch, callOptions) =>
      dispatched('core.pullRequest.create', () =>
        findOpenGitHubPullRequestForBranch(
          repository,
          headBranch,
          writeClient('core.pullRequest.create'),
          callOptions.signal,
        ),
      ),
    updatePullRequest: (ref, input) =>
      dispatched('core.pullRequest.update', async () => {
        try {
          return await updateGitHubPullRequest(
            ref,
            {
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.body === undefined ? {} : { body: input.body }),
              ...(input.baseBranch === undefined
                ? {}
                : { base: input.baseBranch }),
            },
            writeClient('core.pullRequest.update'),
          );
        } catch (error) {
          throw writeRejection(error, false);
        } finally {
          // Sent or not, no read cached before the write is served after it.
          invalidateGitHubPullRequest(ref);
        }
      }),
  };
}

/**
 * The credential epoch the daemon's pull request reads compare (CAN-4109):
 * the legacy PAT generation, which every desktop save and removal changes
 * first, and a count of the sets and clears made through the daemon itself,
 * which any token holder may call. `authority` is the credential authority
 * those calls must use; a set or clear that throws counts too. `null` while
 * there is no legacy PAT.
 */
export function createGitHubCredentialEpoch(options: {
  readonly authority: GitHubCredentialAuthority;
  readonly legacyGeneration: () => Promise<string | null>;
}): {
  readonly authority: GitHubCredentialAuthority;
  readonly epoch: () => Promise<string | null>;
} {
  let mutations = 0;
  const counted = async <T>(write: () => Promise<T>): Promise<T> => {
    mutations += 1;
    try {
      return await write();
    } finally {
      mutations += 1;
    }
  };
  const { authority } = options;
  return {
    authority: {
      resolve: (purpose) => authority.resolve(purpose),
      set: (input) => counted(() => authority.set(input)),
      clear: () => counted(() => authority.clear()),
      importIfAbsent: (input) => counted(() => authority.importIfAbsent(input)),
    },
    epoch: async () => {
      const generation = await options.legacyGeneration();
      return generation === null ? null : `${mutations}:${generation}`;
    },
  };
}

/**
 * The daemon's `core.pullRequest` read module (CAN-4109): the recorded
 * repository's checkout names the GitHub repository, and every GitHub request
 * goes through the read transport under a single-use `github-api` lease.
 */
export function createDaemonPullRequestReads(options: {
  readonly leases: GitHubCredentialLeasePort;
  readonly dataRoot: string;
  readonly readOriginUrl: (repoPath: string) => Promise<string>;
  /** See {@link createDaemonGitHubRequestHandle}'s `credentialEpoch`. */
  readonly credentialEpoch: () => Promise<string | null>;
  readonly log: (message: string) => void;
  readonly fetch?: typeof fetch;
}): { readonly module: RuntimeModule; shutdown(): void } {
  const broker = createDaemonGitHubReadBroker({
    transport: createDaemonGitHubReadTransport({
      leases: options.leases,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    }),
    log: options.log,
  });
  const github = createDaemonGitHubRequestHandle({
    broker,
    describe: readsOnly,
    credentialEpoch: options.credentialEpoch,
    isRecordedRepository: createRecordedGitHubRepositories({
      dataRoot: options.dataRoot,
      readOriginUrl: options.readOriginUrl,
    }),
  });
  return {
    module: createCorePullRequestModule(
      createDaemonPullRequestHost({
        github,
        dataRoot: options.dataRoot,
        readOriginUrl: options.readOriginUrl,
      }),
    ),
    shutdown: () => broker.shutdown(),
  };
}
