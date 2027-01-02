import {
  GitHubRequestError,
  type GitHubCredentialDescription,
  type GitHubMergeResult,
  type GitHubPullRequestRecord,
  type GitHubRepositoryRef,
  type GitHubRequestErrorCode,
  type GitHubRequestHandle,
} from '@canopy/core-runtime/node/github';
import { join } from 'node:path';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CORE_PULL_REQUEST_PICKER_QUERY_DEFINITIONS,
  CORE_PULL_REQUEST_REFERENCE_PREVIEW_QUERY_DEFINITIONS,
  type CanopyQueryHandler,
} from '@canopy/protocol/canopy-core';
import type { CloudAccountRequestPort } from '@canopy/core-runtime/node/cloud-account/request-port';
import { GitHubGraphQlRateLimitError } from '@canopy/core-runtime/node/github/broker/errors';
import { createGitHubReferencePreviewReader } from '@canopy/core-runtime/node/github/reference-preview';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import type { GitHubCredentialLeasePort } from '@canopy/core-runtime/node/git';
import type {
  GitHubCredentialAuthority,
  GitHubCredentialMutation,
} from '@canopy/core-runtime/node/vault';
import {
  createDaemonPullRequestHost,
  createRecordedGitHubRepositories,
  githubRepositoryOfRemote,
  recordedWorkspaceType,
} from '@canopy/core-runtime/node/github/daemon-pull-request-host';
import {
  createCorePullRequestPickerHandlers,
  createPullRequestPickerReads,
  PULL_REQUEST_PICKER_LIST_DOCUMENTS,
} from '@canopy/core-runtime/node/github/pull-request-picker';
import { createCorePullRequestModule } from '@canopy/core-runtime/node/github/pull-request-read-module';
import {
  createDaemonGitHubBroker,
  type DaemonGitHubBroker,
  type DaemonGitHubCredentialVerifier,
  type GitHubReadDocuments,
  type GitHubReadOperation,
  type GitHubReadTransport,
} from '@canopy/core-runtime/node/github/daemon-github-broker';
import { OPEN_PR_GRAPHQL_STATE_QUERY } from '@canopy/core-runtime/node/github/pr-sweep';
import { createPrTrackingReader } from '@canopy/core-runtime/node/github/pr-tracking-reader';
import type { PrTrackingReader } from '@canopy/core-runtime/node/github/pr-tracking-snapshot';
import { normalizeGitHubHeaders } from '@canopy/core-runtime/node/github/broker/rate-limit';
import {
  GitHubBrokerCredentialResetError,
  GitHubBrokerError,
  isGitHubBrokerError,
  setGitHubBrokerProvider,
} from '@canopy/desktop-shared/node/github/broker-host';
import {
  GITHUB_PULL_REQUEST_READ_DOCUMENTS,
  getGitHubPullRequestStatus,
  invalidateGitHubPullRequest,
  listGitHubPullRequestProjections,
  readGitHubPullRequestProjection,
  dropGitHubPullRequestReadCache,
  resetGitHubPullRequestReadModel,
  type GitHubPullRequestProjection,
  type GitHubPullRequestStatusView,
} from '@canopy/desktop-shared/node/github/github-pr-read-model';
import {
  GITHUB_MERGE_QUEUE_READ_DOCUMENT,
  getGitHubMergeQueue,
  dropGitHubMergeQueueReadCache,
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
  closeGitHubPullRequest,
  createGitHubPullRequest,
  findOpenGitHubPullRequestForBranch,
  readGitHubBranchHead,
  reopenGitHubPullRequest,
  replaceGitHubPullRequestLabels,
  requestGitHubPullRequestReviewers,
  updateGitHubPullRequest,
} from '@canopy/desktop-shared/node/github/pull-request-writes';
import {
  createDaemonGitHubReadTransport,
  resolveGitHubCliScope,
  resolveGitHubDerivedCredentialScope,
} from './github-read-transport';
import type { DaemonPrPollerGitHubReads } from './github-pr-poller-identity';
import { createDaemonWorkspacePortS2Members } from './chat-workspace-port-s2';
import { createGitHubCliFallbackLeasePort } from './github-cli-credential';

const REFERENCE_PREVIEW_ITEM_QUERY = `
  query ($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      issueOrPullRequest(number: $number) {
        __typename
        ... on Issue { title body url state updatedAt author { login avatarUrl } }
        ... on PullRequest { title body url state updatedAt isDraft mergedAt author { login avatarUrl } }
      }
    }
  }
`;

const REFERENCE_PREVIEW_PULL_SIZE_QUERY = `
  query ($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) { additions deletions changedFiles }
    }
  }
`;

const REFERENCE_PREVIEW_REPOSITORY_QUERY = `
  query ($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      nameWithOwner url description isPrivate isArchived updatedAt
    }
  }
`;

export const DAEMON_GITHUB_READ_DOCUMENTS: GitHubReadDocuments = Object.freeze({
  'core.pullRequest.get': GITHUB_PULL_REQUEST_READ_DOCUMENTS.get,
  'core.pullRequest.list': GITHUB_PULL_REQUEST_READ_DOCUMENTS.list,
  'core.pullRequest.mergeQueue.get': Object.freeze([
    GITHUB_MERGE_QUEUE_READ_DOCUMENT,
  ]),
  'core.pullRequest.picker.list': PULL_REQUEST_PICKER_LIST_DOCUMENTS,
  'core.pullRequest.picker.resolve': GITHUB_PULL_REQUEST_READ_DOCUMENTS.get,
  'core.pullRequest.referencePreview.read': Object.freeze([
    REFERENCE_PREVIEW_ITEM_QUERY,
    REFERENCE_PREVIEW_PULL_SIZE_QUERY,
    REFERENCE_PREVIEW_REPOSITORY_QUERY,
    ...GITHUB_PULL_REQUEST_READ_DOCUMENTS.get,
  ]),
  'core.pullRequest.poller.poll': Object.freeze([OPEN_PR_GRAPHQL_STATE_QUERY]),
  'core.pullRequest.create': Object.freeze([]),
  'core.pullRequest.update': Object.freeze([]),
  'core.pullRequest.merge': GITHUB_PULL_REQUEST_READ_DOCUMENTS.get,
  'core.pullRequest.close': Object.freeze([]),
  'core.pullRequest.reopen': Object.freeze([]),
  'core.pullRequest.labels.replace': Object.freeze([]),
  'core.pullRequest.reviewers.request': Object.freeze([]),
});

export function assertDaemonPullRequestWrite(operation: string): void {
  if (
    operation.startsWith('core.pullRequest.') &&
    (operation === 'core.pullRequest.poller.poll' ||
      !Object.prototype.hasOwnProperty.call(
        DAEMON_GITHUB_READ_DOCUMENTS,
        operation,
      ))
  ) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message:
        'This pull request operation is not hosted by the background service.',
      retry: { kind: 'never' },
    });
  }
}

export function createDaemonGitHubReadBroker(options: {
  readonly transport: GitHubReadTransport;
  readonly verifyCredential?: DaemonGitHubCredentialVerifier;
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

const REPOSITORY = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/;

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

export function createDaemonGitHubRequestHandle(options: {
  broker: DaemonGitHubBroker;
  describe: () => Promise<GitHubCredentialDescription>;
  isRecordedRepository: (ref: GitHubRepositoryRef) => Promise<boolean>;
  credentialEpoch: () => Promise<string | null>;
  githubCliFallback?: GitHubCredentialLeasePort;
  vaultProtection?: () => Promise<string>;
}): GitHubRequestHandle & {
  dispatchRead<T>(
    operation: GitHubReadOperation,
    read: (credential: string | null) => Promise<T>,
  ): Promise<T>;
} {
  setGitHubBrokerProvider(() => options.broker.current());
  let served: string | null = null;
  const dispatched = async <T>(
    operation: GitHubReadOperation,
    read: (credential: string | null) => Promise<T>,
  ): Promise<T> => {
    let epoch: string | null | undefined;
    try {
      epoch = await options.credentialEpoch();
    } catch {
      epoch = undefined;
    }
    if (epoch === undefined && options.githubCliFallback)
      throw new GitHubRequestError(
        'not_authenticated',
        'GitHub credential state is unavailable.',
      );
    const fallback = options.githubCliFallback;
    const githubCliScope =
      epoch === null && fallback
        ? await translated(() =>
            resolveGitHubCliScope(fallback, operation, options.vaultProtection),
          )
        : undefined;
    const namespace = epoch ?? null;
    if (
      (served !== null && namespace !== served) ||
      (namespace === null && githubCliScope === undefined)
    )
      options.broker.resetCredentials('stored');
    if (namespace === null || namespace !== served) {
      resetGitHubPullRequestReadModel();
      resetGitHubMergeQueueReadModel();
    }
    served = namespace;
    const credential =
      namespace !== null
        ? `pat:${namespace}`
        : githubCliScope !== undefined
          ? `gh:${githubCliScope}`
          : null;
    return translated(() =>
      options.broker.dispatch(operation, () => read(credential), {
        githubCliScope,
      }),
    );
  };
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
    dispatchRead: dispatched,
    describe: options.describe,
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
          invalidateGitHubPullRequest(ref);
        }
      }),
    closePullRequest: (ref) =>
      dispatched('core.pullRequest.close', async () => {
        try {
          return await closeGitHubPullRequest(
            ref,
            writeClient('core.pullRequest.close'),
          );
        } catch (error) {
          throw writeRejection(error, false);
        }
      }),
    reopenPullRequest: (ref) =>
      dispatched('core.pullRequest.reopen', async () => {
        try {
          return await reopenGitHubPullRequest(
            ref,
            writeClient('core.pullRequest.reopen'),
          );
        } catch (error) {
          throw writeRejection(error, false);
        }
      }),
    replacePullRequestLabels: (ref, labels) =>
      dispatched('core.pullRequest.labels.replace', async () => {
        try {
          await replaceGitHubPullRequestLabels(
            ref,
            labels,
            writeClient('core.pullRequest.labels.replace'),
          );
        } catch (error) {
          throw writeRejection(error, false);
        }
      }),
    requestPullRequestReviewers: (ref, reviewers) =>
      dispatched('core.pullRequest.reviewers.request', async () => {
        try {
          await requestGitHubPullRequestReviewers(
            ref,
            reviewers,
            writeClient('core.pullRequest.reviewers.request'),
          );
        } catch (error) {
          throw writeRejection(error, false);
        }
      }),
  };
}

export function createGitHubCredentialEpoch(options: {
  readonly authority: GitHubCredentialAuthority;
  readonly legacyGeneration: () => Promise<string | null>;
}): {
  readonly authority: GitHubCredentialAuthority;
  readonly epoch: () => Promise<string | null>;
} {
  let commits = 0;
  let started = 0;
  let inFlight = 0;
  const counted = async (
    write: () => Promise<GitHubCredentialMutation>,
    mayHaveWritten: (outcome: GitHubCredentialMutation) => boolean,
  ): Promise<GitHubCredentialMutation> => {
    let written = true;
    started += 1;
    inFlight += 1;
    try {
      const outcome = await write();
      written = mayHaveWritten(outcome);
      return outcome;
    } finally {
      if (written) commits += 1;
      inFlight -= 1;
    }
  };
  const { authority } = options;
  return {
    authority: {
      resolve: (purpose) => authority.resolve(purpose),
      set: (input) => counted(() => authority.set(input), putMayHaveWritten),
      clear: () =>
        counted(
          () => authority.clear(),
          (outcome) => outcome.kind !== 'unchanged',
        ),
      importIfAbsent: (input) =>
        counted(() => authority.importIfAbsent(input), putMayHaveWritten),
    },
    epoch: async () => {
      const generation = await options.legacyGeneration();
      if (generation === null) return null;
      return inFlight > 0
        ? `${String(commits)}:w${String(started)}:${generation}`
        : `${String(commits)}:${generation}`;
    },
  };
}

function putMayHaveWritten(outcome: GitHubCredentialMutation): boolean {
  switch (outcome.kind) {
    case 'committed':
      return true;
    case 'unchanged':
    case 'conflict':
    case 'absent':
      return false;
    case 'blocked':
      return !(
        outcome.reason === 'denied' ||
        outcome.reason === 'locked' ||
        outcome.reason === 'key_missing'
      );
  }
}

export function createDaemonPullRequestReads(options: {
  readonly leases: GitHubCredentialLeasePort;
  readonly githubCliLeases?: GitHubCredentialLeasePort;
  readonly vaultProtection?: () => Promise<string>;
  readonly needsApp?: () => Promise<boolean>;
  readonly dataRoot: string;
  readonly readOriginUrl: (repoPath: string) => Promise<string>;
  readonly credentialEpoch: () => Promise<string | null>;
  readonly cloudAccount?: Pick<
    CloudAccountRequestPort,
    'current' | 'onAccountChanged'
  >;
  readonly log: (message: string) => void;
  readonly fetch?: typeof fetch;
}): {
  readonly module: RuntimeModule;
  readonly prTrackingReader: PrTrackingReader;
  readonly pollerReads: DaemonPrPollerGitHubReads;
  readonly readPullRequestStatus: (
    ref: GitHubPullRequestStatusView['ref'],
    signal?: AbortSignal,
  ) => Promise<GitHubPullRequestStatusView>;
  hasPrBranchHistory(
    repoPath: string,
    branchName: string,
    signal: AbortSignal,
  ): Promise<boolean>;
  clearCaches(): void;
  shutdown(): void;
} {
  const fallback = options.githubCliLeases
    ? createGitHubCliFallbackLeasePort({
        primary: options.leases,
        fallback: options.githubCliLeases,
      })
    : undefined;
  const broker = createDaemonGitHubReadBroker({
    transport: createDaemonGitHubReadTransport({
      leases: fallback ?? options.leases,
      ...(options.needsApp && { needsApp: options.needsApp }),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    }),
    verifyCredential: async ({
      operation,
      githubCliScope,
      credentialScope,
    }) => {
      const ok =
        githubCliScope !== undefined
          ? fallback !== undefined &&
            (await options.credentialEpoch().catch(() => undefined)) === null &&
            (await resolveGitHubCliScope(
              fallback,
              operation,
              options.vaultProtection,
            )) === githubCliScope
          : credentialScope === undefined ||
            (await resolveGitHubDerivedCredentialScope({
              leases: options.leases,
              operation,
              purpose: 'pr-tracking',
              githubCli: false,
              credentialEpoch: options.credentialEpoch,
            })) === credentialScope;
      if (!ok)
        throw new GitHubBrokerError(
          'not_authenticated',
          'GitHub credential changed.',
        );
    },
    log: options.log,
  });
  const github = createDaemonGitHubRequestHandle({
    broker,
    describe: readsOnly,
    credentialEpoch: options.credentialEpoch,
    ...(fallback && { githubCliFallback: fallback }),
    ...(options.vaultProtection && {
      vaultProtection: options.vaultProtection,
    }),
    isRecordedRepository: createRecordedGitHubRepositories({
      dataRoot: options.dataRoot,
      readOriginUrl: options.readOriginUrl,
    }),
  });
  const pickerReads = createPullRequestPickerReads({
    broker: () => broker.current(),
    dispatch: (operation, read) => github.dispatchRead(operation, read),
  });
  const host = createDaemonPullRequestHost({
    github,
    dataRoot: options.dataRoot,
    readOriginUrl: options.readOriginUrl,
    searchTitles: (repository, query) => pickerReads.search(repository, query),
  });
  const pullRequests = createCorePullRequestModule(host);
  const picker = createCorePullRequestPickerHandlers({
    host,
    reads: pickerReads,
    readPullRequest: (ref, signal) =>
      github.dispatchRead('core.pullRequest.picker.resolve', async () => {
        const view = await getGitHubPullRequestStatus(ref, {
          priority: 'interactive',
          caller: 'pr-resolver',
          signal,
        });
        return {
          number: view.ref.number,
          title: view.title,
          url: view.url,
          headBranch: view.headBranch,
          baseBranch: view.baseBranch,
          headRepository: view.headRepository,
        };
      }),
  });
  const previews = createReferencePreviewHandlers({
    dispatchRead: <T>(
      operation: GitHubReadOperation,
      read: () => Promise<T>,
    ): Promise<T> => github.dispatchRead(operation, read),
    broker,
    leases: fallback ?? options.leases,
    githubCli: fallback !== undefined,
    credentialEpoch: options.credentialEpoch,
    ...(options.cloudAccount && { cloudAccount: options.cloudAccount }),
    dataRoot: options.dataRoot,
    readOriginUrl: options.readOriginUrl,
  });
  const poll = 'core.pullRequest.poller.poll' as const;
  const resolvePollerScope = async (): Promise<{
    readonly githubCliScope?: string;
    readonly credentialScope?: string;
  }> =>
    fallback && (await options.credentialEpoch()) === null
      ? {
          githubCliScope: await resolveGitHubCliScope(
            fallback,
            poll,
            options.vaultProtection,
          ),
        }
      : {
          credentialScope:
            (await resolveGitHubDerivedCredentialScope({
              leases: options.leases,
              operation: poll,
              purpose: 'pr-tracking',
              githubCli: false,
              credentialEpoch: options.credentialEpoch,
            })) ?? undefined,
        };
  const prTrackingReader = createPrTrackingReader({
    broker,
    resolveScope: resolvePollerScope,
  });
  const encodePrHistoryQuery = (value: string): string =>
    encodeURIComponent(value).replace(
      /[!'()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  const hasPrBranchHistory = async (
    repoPath: string,
    branchName: string,
    signal: AbortSignal,
  ): Promise<boolean> => {
    if (signal.aborted) throw signal.reason ?? new Error('Cancelled');
    let originUrl: string;
    try {
      originUrl = await options.readOriginUrl(repoPath);
    } catch {
      return false;
    }
    const remote = githubRepositoryOfRemote(originUrl);
    if (!remote) return false;
    const head = encodePrHistoryQuery(`${remote.owner}:${branchName}`);
    const path = `/repos/${remote.owner}/${remote.repo}/pulls?head=${head}&state=all&per_page=1`;
    try {
      const scope = await resolvePollerScope();
      if (signal.aborted) throw signal.reason ?? new Error('Cancelled');
      const result = await broker.dispatch(
        poll,
        () =>
          broker.current().execute(
            async (client) => {
              const response = await client.send({ method: 'GET', path });
              const data = Array.isArray(response.data) ? response.data : [];
              return {
                status: response.status,
                headers: response.headers,
                data,
              };
            },
            {
              priority: 'background',
              operation: 'read',
              idempotency: 'safe',
              timeoutMs: 15_000,
              caller: 'daemon-branch-naming-pr-history',
              signal,
              resourceKey: path,
              conditional: true,
              isCachedData: (value): value is unknown[] => Array.isArray(value),
            },
          ),
        scope,
      );
      return Array.isArray(result.data) && result.data.length > 0;
    } catch (error) {
      if (signal.aborted) throw error;
      return false;
    }
  };
  return {
    prTrackingReader,
    pollerReads: {
      broker,
      reader: prTrackingReader,
      resolveScope: resolvePollerScope,
      derivedScope: (accountIdentity) =>
        resolveGitHubDerivedCredentialScope({
          leases: fallback ?? options.leases,
          operation: poll,
          purpose:
            accountIdentity === undefined ? 'pr-tracking' : 'reference-preview',
          githubCli: fallback !== undefined,
          credentialEpoch: options.credentialEpoch,
          ...(accountIdentity !== undefined && { accountIdentity }),
        }),
    },
    hasPrBranchHistory,
    readPullRequestStatus: (ref, signal) =>
      github
        .dispatchRead('core.pullRequest.get', () =>
          getGitHubPullRequestStatus(ref, {
            priority: 'interactive',
            caller: 'agent-pr-status',
            ...(signal ? { signal } : {}),
          }),
        )
        .catch((error: unknown) => {
          throw brokerFailure(error);
        }),
    module: {
      ...pullRequests,
      definitions: {
        ...pullRequests.definitions,
        queries: {
          ...pullRequests.definitions.queries,
          ...CORE_PULL_REQUEST_PICKER_QUERY_DEFINITIONS,
          ...CORE_PULL_REQUEST_REFERENCE_PREVIEW_QUERY_DEFINITIONS,
        },
      },
      handlers: {
        ...pullRequests.handlers,
        queries: {
          ...pullRequests.handlers.queries,
          ...picker,
          ...previews,
        },
      },
    },
    clearCaches: (): void => {
      dropGitHubPullRequestReadCache();
      dropGitHubMergeQueueReadCache();
      pickerReads.clear();
      broker.resetCredentials();
    },
    shutdown: () => broker.shutdown(),
  };
}

const REFERENCE_PREVIEW_READ = 'core.pullRequest.referencePreview.read';
const CHECKS_STATE = {
  success: 'passing',
  failure: 'failing',
  pending: 'pending',
  none: 'none',
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function graphQlRepository(body: unknown): Record<string, unknown> | null {
  const data = isRecord(body) ? body.data : undefined;
  const repository = isRecord(data) ? data.repository : undefined;
  return isRecord(repository) ? repository : null;
}

function restIssueOf(body: unknown): Record<string, unknown> | null {
  const node = graphQlRepository(body)?.issueOrPullRequest;
  if (!isRecord(node)) return null;
  const author = isRecord(node.author)
    ? { login: node.author.login, avatar_url: node.author.avatarUrl }
    : null;
  return {
    title: node.title,
    body: node.body,
    html_url: node.url,
    state:
      node.state === 'OPEN'
        ? 'open'
        : node.state === 'CLOSED' || node.state === 'MERGED'
          ? 'closed'
          : null,
    updated_at: node.updatedAt,
    user: author,
    ...(node.__typename === 'PullRequest' && {
      draft: node.isDraft,
      pull_request: { merged_at: node.mergedAt ?? null },
    }),
  };
}

function restRepositoryOf(body: unknown): Record<string, unknown> | null {
  const node = graphQlRepository(body);
  return node
    ? {
        full_name: node.nameWithOwner,
        html_url: node.url,
        description: node.description,
        private: node.isPrivate,
        archived: node.isArchived,
        updated_at: node.updatedAt,
      }
    : null;
}

function brokerFailure(error: unknown): unknown {
  if (!(error instanceof GitHubRequestError)) return error;
  if (isGitHubBrokerError(error.cause)) return error.cause;
  return error.code === 'not_authenticated' && error.cause === undefined
    ? new GitHubBrokerError('not_authenticated', error.message, {
        cause: error,
      })
    : error;
}

function settleOnAbort<T>(
  read: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const reason = (): Error =>
    signal.reason instanceof Error
      ? signal.reason
      : new DOMException('The call ended.', 'AbortError');
  if (signal.aborted) return Promise.reject(reason());
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(reason());
    signal.addEventListener('abort', abort, { once: true });
    void read()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

export function createReferencePreviewHandlers(options: {
  readonly dispatchRead: <T>(
    operation: GitHubReadOperation,
    read: () => Promise<T>,
  ) => Promise<T>;
  readonly broker: DaemonGitHubBroker;
  readonly leases: GitHubCredentialLeasePort;
  readonly githubCli: boolean;
  readonly credentialEpoch: () => Promise<string | null>;
  readonly cloudAccount?: Pick<
    CloudAccountRequestPort,
    'current' | 'onAccountChanged'
  >;
  readonly dataRoot: string;
  readonly readOriginUrl: (repoPath: string) => Promise<string>;
}): {
  [
    K in keyof typeof CORE_PULL_REQUEST_REFERENCE_PREVIEW_QUERY_DEFINITIONS
  ]: CanopyQueryHandler<K, CanopyHandlerContext>;
} {
  let accountGeneration = 0;
  options.cloudAccount?.onAccountChanged(() => {
    accountGeneration += 1;
  });
  const resolveScope = (): Promise<string | null> =>
    resolveGitHubDerivedCredentialScope({
      leases: options.leases,
      operation: REFERENCE_PREVIEW_READ,
      purpose: 'reference-preview',
      githubCli: options.githubCli,
      credentialEpoch: options.credentialEpoch,
      ...(options.cloudAccount && { cloudAccount: options.cloudAccount }),
    });
  const graphQl = async <T>(
    query: string,
    variables: Readonly<Record<string, unknown>>,
    map: (body: unknown) => T,
    signal?: AbortSignal,
  ): Promise<T> => {
    const result = await options.broker.current().execute<T>(
      async (client) => {
        const response = await client.request('POST /graphql', {
          query,
          variables,
        });
        const body = response.data;
        const errors = isRecord(body) ? body.errors : undefined;
        if (
          Array.isArray(errors) &&
          errors.some(
            (error) => isRecord(error) && error.type === 'RATE_LIMITED',
          )
        )
          throw new GitHubGraphQlRateLimitError(response.headers);
        return {
          status: response.status,
          headers: response.headers,
          data: map(body),
        };
      },
      {
        priority: 'interactive',
        operation: 'read',
        idempotency: 'safe',
        timeoutMs: 15_000,
        resource: 'graphql',
        caller: 'reference-preview',
        ...(signal ? { signal } : {}),
      },
    );
    if (result.kind !== 'read')
      throw new GitHubBrokerError(
        'invalid_response',
        'GitHub reference preview read returned a mutation result.',
      );
    return result.data;
  };
  const read = <T>(run: () => Promise<T>): Promise<T> =>
    options.dispatchRead(REFERENCE_PREVIEW_READ, run).catch((error) => {
      throw brokerFailure(error);
    });
  const manifests = createW5RecordImageReaders({
    root: () => join(options.dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();
  const worktrees = createDaemonWorkspacePortS2Members({
    dataRoot: options.dataRoot,
  });
  const workspaceTypeOf = async (
    projectId: string,
  ): Promise<ReturnType<typeof recordedWorkspaceType> | null> => {
    const manifest = await manifests.read(projectId);
    if (manifest.authority === 'absent') return null;
    if (manifest.authority !== 'ok')
      throw new Error('The workspace record is unreadable.');
    return recordedWorkspaceType(manifest.document);
  };
  const reader = createGitHubReferencePreviewReader({
    resolveScope,
    generation: () => String(accountGeneration),
    requestItem: (item) =>
      read(() =>
        graphQl(
          REFERENCE_PREVIEW_ITEM_QUERY,
          { owner: item.owner, name: item.repository, number: item.number },
          restIssueOf,
        ),
      ),
    readPullState: () => Promise.resolve(null),
    readPullFacts: (item, readOptions) =>
      read(async () => {
        const signal = readOptions?.signal;
        const [size, status] = await Promise.all([
          graphQl(
            REFERENCE_PREVIEW_PULL_SIZE_QUERY,
            { owner: item.owner, name: item.repository, number: item.number },
            (body) => graphQlRepository(body)?.pullRequest,
            signal,
          ),
          getGitHubPullRequestStatus(
            { owner: item.owner, repo: item.repository, number: item.number },
            {
              priority: 'interactive',
              caller: 'reference-preview',
              ...(signal ? { signal } : {}),
            },
          ),
        ]);
        if (!isRecord(size)) return null;
        return {
          additions: size.additions,
          deletions: size.deletions,
          changedFiles: size.changedFiles,
          mergeable: status.mergeable,
          checks: status.checks.available
            ? CHECKS_STATE[status.checks.state]
            : 'none',
          reviewDecision:
            status.reviewDecision === 'review_required'
              ? null
              : status.reviewDecision,
          inMergeQueue: status.mergeQueue.inQueue,
        };
      }),
    requestRepository: (repository) =>
      read(() =>
        graphQl(
          REFERENCE_PREVIEW_REPOSITORY_QUERY,
          { owner: repository.owner, name: repository.repository },
          restRepositoryOf,
        ),
      ),
    isCoworkProject: async (projectId) =>
      (await workspaceTypeOf(projectId).catch(() => null)) === 'cowork',
    resolveOriginRepository: async ({ projectId, worktreeId }) => {
      if ((await workspaceTypeOf(projectId)) !== 'single-repo') return null;
      const remote = githubRepositoryOfRemote(
        await options.readOriginUrl(
          worktrees.getWorktreeDir(projectId, worktreeId),
        ),
      );
      return remote ? `${remote.owner}/${remote.repo}`.toLowerCase() : null;
    },
    now: () => Date.now(),
  });
  return {
    'core.pullRequest.referencePreview.scope': () => reader.readScope(),
    'core.pullRequest.referencePreview.origin': ({ origin }, { signal }) =>
      settleOnAbort(() => reader.readOrigin(origin), signal),
    'core.pullRequest.referencePreview.read': ({ target }) =>
      reader.read(target),
  };
}
