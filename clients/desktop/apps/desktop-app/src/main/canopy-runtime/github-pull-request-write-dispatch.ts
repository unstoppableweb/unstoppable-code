import { randomUUID } from 'node:crypto';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/desktop-shared/types';
import {
  CORE_PULL_REQUEST_GRANTS,
  CorePullRequestCreateParamsSchema,
  CorePullRequestPatchSchema,
  GITHUB_INTEGRATION_ID,
  type CanopyCallerDescriptor,
  type CorePullRequest,
  type CorePullRequestCreateParams,
  type CorePullRequestPatch,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  mintPullRequestId,
  mintRepositoryId,
  sameGitHubRepository,
  type RecordedRepositoryRef,
} from '@canopy/core-runtime/node/github/pull-request-ids';
import { type GitHubRepositoryRef } from '@canopy/core-runtime/node/github/request-handle';
import {
  runInGitHubProjection,
  type PullRequestWriteCapture,
  type PullRequestMergeCapture,
} from '../github/projection-capture';
import { getRemoteUrl, resolveRefSha } from '../lib/git';
import {
  closePrForRepo,
  createPrForRepo,
  mergePrForRepo,
  type MergePrForRepoResult,
  parseGitHubRemote,
  postPrCommentForRepo,
  updatePrBaseBranchForRepo,
} from '../lib/github-pr';
import { isMultiRepoWorkspace } from '../lib/workspace-registry';
import { readPullRequestsOnDaemon } from '../lib/daemon-pull-request-route';
import {
  isDaemonPullRequestOutage,
  preflightPullRequestLifecycleWrite,
  routePullRequestBaseUpdate,
  routePullRequestCreate,
  routePullRequestMerge,
  writeUnavailable,
} from '../lib/daemon-pull-request-write-route';
import {
  desktopCorePullRequestHost,
  type CorePullRequestDispatcher,
} from './core-pull-request-adapter';
import {
  hostError,
  withGrant,
  type LazyCaller,
} from './github-pull-request-dispatch';

export interface PullRequestCreateStepInput {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly repoId: string | undefined;
  readonly repoPath: string;
  readonly headBranch: string;
  readonly title: string;
  readonly body: string;
  readonly baseBranch: string;
}

export interface PullRequestCreateStepResult {
  prNumber: number;
  prUrl: string;
  created: boolean;
}

export type PullRequestCreateStep = (
  input: PullRequestCreateStepInput,
) => Promise<PullRequestCreateStepResult>;

const STATE_CHANGED = 'PR state changed. Refresh and try again.';

function createPullRequestDirectly(
  input: PullRequestCreateStepInput,
  verifiedRepository?: GitHubRepositoryRef,
): Promise<PullRequestCreateStepResult> {
  return createPrForRepo(
    input.repoPath,
    input.headBranch,
    input.title,
    input.body,
    input.baseBranch,
    false,
    verifiedRepository,
  );
}

interface RecordedCheckout {
  readonly repository: RecordedRepositoryRef;
  readonly repositoryId: string;
  readonly github: GitHubRepositoryRef;
}

function hasCode(error: unknown, ...codes: string[]): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code !== undefined &&
    codes.includes(error.payload.code)
  );
}

function refusedCaller(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    (error.payload.kind === 'permission_denied' ||
      error.payload.kind === 'unauthenticated')
  );
}

async function recordedCheckout(input: {
  readonly projectId: string;
  readonly repoId?: string | undefined;
  readonly repoPath: string;
}): Promise<RecordedCheckout | null> {
  const { projectId, repoId, repoPath } = input;
  const member =
    isMultiRepoWorkspace(projectId) &&
    repoId !== undefined &&
    repoId !== WORKSPACE_ROOT_REPO_ID
      ? repoId
      : undefined;
  const repository: RecordedRepositoryRef = {
    workspaceId: projectId,
    ...(member === undefined ? {} : { repoId: member }),
  };
  const repositoryId = mintRepositoryId(repository);
  if (repositoryId === null) return null;
  const recorded = await desktopCorePullRequestHost
    .resolveRepository(repository, 'write')
    .catch(() => null);
  if (recorded === null) return null;
  const checkoutUrl = await getRemoteUrl(repoPath);
  const checkout = checkoutUrl ? parseGitHubRemote(checkoutUrl) : null;
  if (checkout === null || !sameGitHubRepository(checkout, recorded))
    return null;
  return { repository, repositoryId, github: recorded };
}

function prIdOf(
  binding: RecordedCheckout | null,
  number: number,
): string | null {
  return (
    binding &&
    mintPullRequestId({
      repository: binding.repository,
      github: binding.github,
      number,
    })
  );
}

function readPullRequest(
  dispatcher: CorePullRequestDispatcher,
  caller: CanopyCallerDescriptor,
  pullRequestId: string,
): Promise<CorePullRequest> {
  return dispatcher.query(
    'core.pullRequest.get',
    { pullRequestId, refresh: true },
    { caller: withGrant(caller, CORE_PULL_REQUEST_GRANTS.read) },
  );
}

function rethrowCreateHeadChanged(error: unknown): void {
  if (
    hasCode(
      error,
      'core.pullRequest.create.headMissing',
      'core.pullRequest.create.headMismatch',
    )
  )
    throw new Error(STATE_CHANGED);
}

function handleMergeError(
  error: unknown,
  direct: () => Promise<MergePrForRepoResult>,
): Promise<MergePrForRepoResult> | null {
  if (refusedCaller(error)) throw hostError(error);
  if (hasCode(error, 'core.pullRequest.merge.headMismatch'))
    throw new Error(
      'Cannot retry the pull request merge because the PR head commit changed.',
    );
  if (
    hasCode(
      error,
      'core.pullRequest.merge.revisionConflict',
      'core.pullRequest.repositoryUnavailable',
    )
  )
    throw new Error(STATE_CHANGED);
  if (hasCode(error, 'core.pullRequest.merge.mergeQueueRequired'))
    return direct();
  return null;
}

const postedCloseComments = new Set<string>();

async function originHead(
  repoPath: string,
  branch: string,
): Promise<string | null> {
  const sha = (
    await resolveRefSha(
      repoPath,
      `refs/remotes/origin/${branch}^{commit}`,
    ).catch(() => '')
  ).trim();
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha) ? sha : null;
}

function capturedCreate(
  written: NonNullable<PullRequestWriteCapture['written']>,
): PullRequestCreateStepResult {
  return {
    prNumber: written.number,
    prUrl: written.url,
    created: written.created,
  };
}

async function routedCreate(
  caller: CanopyCallerDescriptor,
  params: CorePullRequestCreateParams,
): Promise<PullRequestCreateStepResult | null> {
  let answer: CorePullRequest | null;
  try {
    answer = await routePullRequestCreate(caller, params);
  } catch (error) {
    rethrowCreateHeadChanged(error);
    throw error;
  }
  if (answer === null) return null;
  return {
    prNumber: answer.number,
    prUrl: answer.url,
    created: answer.created === true,
  };
}

async function routedBaseUpdate(
  caller: CanopyCallerDescriptor,
  pullRequestId: string,
  expectedRevision: number,
  patch: CorePullRequestPatch,
): Promise<{ prUrl: string } | null> {
  let answer: CorePullRequest | null;
  try {
    answer = await routePullRequestBaseUpdate(caller, {
      pullRequestId,
      expectedRevision,
      patch,
    });
  } catch (error) {
    if (
      hasCode(
        error,
        'core.pullRequest.update.revisionConflict',
        'core.pullRequest.repositoryUnavailable',
      )
    )
      throw new Error(STATE_CHANGED);
    throw error;
  }
  return answer === null ? null : { prUrl: answer.url };
}

export function dispatchedPullRequestCreate(
  dispatcher: CorePullRequestDispatcher,
  resolveCaller: LazyCaller,
): PullRequestCreateStep {
  return async (input) => {
    const binding = await recordedCheckout(input);
    const expectedHeadSha =
      binding === null
        ? null
        : await originHead(input.repoPath, input.headBranch);
    const params: CorePullRequestCreateParams | null =
      binding === null || expectedHeadSha === null
        ? null
        : {
            integrationId: GITHUB_INTEGRATION_ID,
            repositoryId: binding.repositoryId,
            title: input.title,
            body: input.body,
            baseBranch: input.baseBranch,
            headBranch: input.headBranch,
            expectedHeadSha,
            draft: false,
          };
    if (
      params === null ||
      !CorePullRequestCreateParamsSchema.safeParse(params).success
    )
      return createPullRequestDirectly(input, binding?.github);
    const routed = await routedCreate(resolveCaller(), params);
    if (routed !== null) return routed;
    const caller = withGrant(
      resolveCaller(),
      CORE_PULL_REQUEST_GRANTS.lifecycleWrite,
    );
    const capture: PullRequestWriteCapture = { kind: 'write' };
    try {
      await runInGitHubProjection(capture, () =>
        dispatcher.instruction('core.pullRequest.create', params, {
          caller,
          metadata: { idempotencyKey: randomUUID() },
        }),
      );
    } catch (error) {
      if (capture.written) return capturedCreate(capture.written);
      rethrowCreateHeadChanged(error);
      if (
        !capture.mutationSent &&
        hasCode(error, 'core.pullRequest.repositoryUnavailable')
      )
        return createPullRequestDirectly(input, binding?.github);
      throw hostError(error);
    }
    if (!capture.written)
      throw new Error('Pull request creation projection was not captured.');
    return capturedCreate(capture.written);
  };
}

export interface PullRequestBaseUpdateInput {
  readonly projectId: string;
  readonly repoId: string | undefined;
  readonly repoPath: string;
  readonly prNumber: number;
  readonly newBaseBranch: string;
}

export async function updatePullRequestBaseForIpc(
  dispatcher: CorePullRequestDispatcher,
  resolveCaller: LazyCaller,
  input: PullRequestBaseUpdateInput,
): Promise<{ prUrl: string }> {
  const caller = resolveCaller();
  const binding = await recordedCheckout(input);
  const direct = (): Promise<{ prUrl: string }> =>
    updatePrBaseBranchForRepo(
      input.repoPath,
      input.prNumber,
      input.newBaseBranch,
      binding?.github,
    );
  const pullRequestId = prIdOf(binding, input.prNumber);
  const patch = {
    title: null,
    body: null,
    baseBranch: input.newBaseBranch,
    draft: null,
  };
  if (
    pullRequestId === null ||
    !CorePullRequestPatchSchema.safeParse(patch).success
  )
    return direct();
  let current: CorePullRequest;
  try {
    current = await readPullRequest(dispatcher, caller, pullRequestId);
  } catch (error) {
    if (refusedCaller(error)) throw error;
    if (isDaemonPullRequestOutage(error)) throw writeUnavailable();
    throw hostError(error);
  }
  const routed = await routedBaseUpdate(
    caller,
    pullRequestId,
    current.revision,
    patch,
  );
  if (routed !== null) return routed;
  const capture: PullRequestWriteCapture = { kind: 'write' };
  try {
    await runInGitHubProjection(capture, () =>
      dispatcher.instruction(
        'core.pullRequest.update',
        { pullRequestId, expectedRevision: current.revision, patch },
        {
          caller: withGrant(caller, CORE_PULL_REQUEST_GRANTS.lifecycleWrite),
          metadata: { idempotencyKey: randomUUID() },
        },
      ),
    );
  } catch (error) {
    if (capture.written) return { prUrl: capture.written.url };
    if (refusedCaller(error) || capture.mutationSent) throw hostError(error);
    return direct();
  }
  if (!capture.written)
    throw new Error('Pull request update projection was not captured.');
  return { prUrl: capture.written.url };
}

export interface PullRequestMergeStepInput {
  readonly projectId: string;
  readonly repoId: string | undefined;
  readonly repoPath: string;
  readonly prNumber: number;
  readonly expectedHeadSha: string;
}

export type PullRequestMergeStep = (
  input: PullRequestMergeStepInput,
) => Promise<MergePrForRepoResult>;

function mergePullRequestDirectly(
  input: PullRequestMergeStepInput,
  verifiedRepository?: GitHubRepositoryRef,
): Promise<MergePrForRepoResult> {
  return mergePrForRepo(input.repoPath, input.prNumber, input.expectedHeadSha, {
    verifiedRepository,
  });
}

async function routedMerge(
  caller: CanopyCallerDescriptor,
  pullRequestId: string,
  input: PullRequestMergeStepInput,
  direct: () => Promise<MergePrForRepoResult>,
): Promise<MergePrForRepoResult | null> {
  let wasMerged = false;
  let answer: CorePullRequest | null;
  try {
    answer = await routePullRequestMerge(caller, async () => {
      let current: CorePullRequest;
      try {
        current = await readPullRequestsOnDaemon((session) =>
          session.query('core.pullRequest.get', {
            pullRequestId,
            refresh: true,
            forMerge: true,
          }),
        );
      } catch (error) {
        if (isDaemonPullRequestOutage(error)) throw writeUnavailable();
        return null;
      }
      wasMerged = current.state === 'merged';
      const ready =
        current.state === 'open' &&
        !current.draft &&
        current.mergeable === 'mergeable' &&
        current.reviewDecision !== 'changes_requested' &&
        current.reviewDecision !== 'review_required' &&
        current.checks.every(
          (check) =>
            check.status === 'completed' &&
            (check.conclusion === 'success' ||
              check.conclusion === 'neutral' ||
              check.conclusion === 'skipped'),
        );
      if (!wasMerged && !ready) return null;
      return {
        pullRequestId,
        expectedRevision: current.revision,
        expectedHeadSha: input.expectedHeadSha,
      };
    });
  } catch (error) {
    const handled = handleMergeError(error, direct);
    if (handled) return handled;
    throw hostError(error);
  }
  if (answer === null) return null;
  return {
    outcome: 'merged',
    newlyMerged: !wasMerged,
    mergeMethod: 'merge',
    mergeCommitSha: null,
  };
}

export function dispatchedPullRequestMerge(
  dispatcher: CorePullRequestDispatcher,
  resolveCaller: LazyCaller,
): PullRequestMergeStep {
  return async (input) => {
    const caller = resolveCaller();
    const binding = await recordedCheckout(input);
    const pullRequestId = prIdOf(binding, input.prNumber);
    const direct = (): Promise<MergePrForRepoResult> =>
      mergePullRequestDirectly(input, binding?.github);
    if (pullRequestId === null) return direct();
    const routed = await routedMerge(caller, pullRequestId, input, direct);
    if (routed !== null) return routed;
    const capture: PullRequestMergeCapture = { kind: 'merge' };
    try {
      await runInGitHubProjection(capture, async () => {
        const current = await readPullRequest(
          dispatcher,
          caller,
          pullRequestId,
        );
        if (capture.policy === undefined)
          throw new Error('Merge policy projection was not captured.');
        await dispatcher.instruction(
          'core.pullRequest.merge',
          {
            pullRequestId,
            expectedRevision: current.revision,
            expectedHeadSha: input.expectedHeadSha,
            strategy: capture.policy.preferredStrategy,
          },
          {
            caller: withGrant(caller, CORE_PULL_REQUEST_GRANTS.lifecycleWrite),
            metadata: { idempotencyKey: randomUUID() },
          },
        );
      });
    } catch (error) {
      if (capture.result) return capture.result;
      const handled = handleMergeError(error, direct);
      if (handled) return handled;
      if (capture.mutationSent) throw hostError(error);
      return direct();
    }
    if (capture.result) return capture.result;
    return {
      outcome: 'merged',
      newlyMerged: false,
      mergeMethod: capture.policy?.preferredStrategy ?? 'merge',
      mergeCommitSha: null,
    };
  };
}

export interface PullRequestCloseInput {
  readonly projectId: string;
  readonly repoId?: string | undefined;
  readonly repoPath: string;
  readonly prNumber: number;
  readonly comment?: string | undefined;
}

export async function closePullRequestForIpc(
  dispatcher: CorePullRequestDispatcher,
  resolveCaller: LazyCaller,
  input: PullRequestCloseInput,
): Promise<void> {
  const caller = resolveCaller();
  const binding = await recordedCheckout(input);
  const pullRequestId = prIdOf(binding, input.prNumber);
  const closeDirect = (comment?: string): Promise<void> =>
    closePrForRepo(input.repoPath, input.prNumber, comment, binding?.github);
  if (binding === null || pullRequestId === null) {
    await closeDirect(input.comment);
    return;
  }

  const readCurrent = (): Promise<CorePullRequest> =>
    readPullRequest(dispatcher, caller, pullRequestId);

  let current: CorePullRequest;
  try {
    current = await readCurrent();
  } catch (error) {
    if (refusedCaller(error)) throw error;
    if (isDaemonPullRequestOutage(error)) throw writeUnavailable();
    throw hostError(error);
  }

  const commentKey = input.comment ? `${pullRequestId}\0${input.comment}` : '';
  const clearComment = (): void => {
    if (commentKey) postedCloseComments.delete(commentKey);
  };
  if (current.state === 'closed') {
    clearComment();
    return;
  }

  let expectedRevision = current.revision;
  if (input.comment && !postedCloseComments.has(commentKey)) {
    await preflightPullRequestLifecycleWrite();
    await postPrCommentForRepo(
      input.repoPath,
      input.prNumber,
      input.comment,
      binding.github,
    );
    if (postedCloseComments.size >= 64) postedCloseComments.clear();
    postedCloseComments.add(commentKey);
    try {
      expectedRevision = (await readCurrent()).revision;
    } catch (error) {
      if (isDaemonPullRequestOutage(error)) throw writeUnavailable();
      if (!refusedCaller(error)) throw hostError(error);
      clearComment();
      throw error;
    }
  }

  const dispatchClose = (revision: number): Promise<CorePullRequest> =>
    dispatcher.instruction(
      'core.pullRequest.close',
      { pullRequestId, expectedRevision: revision },
      {
        caller: withGrant(caller, CORE_PULL_REQUEST_GRANTS.lifecycleWrite),
        metadata: { idempotencyKey: randomUUID() },
      },
    );

  try {
    await dispatchClose(expectedRevision);
    clearComment();
  } catch (error) {
    if (hasCode(error, 'core.pullRequest.close.revisionConflict')) {
      let refreshed: CorePullRequest;
      try {
        refreshed = await readCurrent();
      } catch (readError) {
        if (isDaemonPullRequestOutage(readError)) throw writeUnavailable();
        clearComment();
        if (refusedCaller(readError)) throw readError;
        if (hasCode(readError, 'core.pullRequest.repositoryUnavailable'))
          throw new Error(STATE_CHANGED);
        throw readError;
      }
      if (refreshed.state === 'closed') {
        clearComment();
        return;
      }
      try {
        await dispatchClose(refreshed.revision);
        clearComment();
        return;
      } catch (retryError) {
        if (!isDaemonPullRequestOutage(retryError)) clearComment();
        if (
          hasCode(
            retryError,
            'core.pullRequest.close.revisionConflict',
            'core.pullRequest.repositoryUnavailable',
          )
        )
          throw new Error(STATE_CHANGED);
        throw retryError;
      }
    }
    if (!isDaemonPullRequestOutage(error)) clearComment();
    if (hasCode(error, 'core.pullRequest.repositoryUnavailable'))
      throw new Error(STATE_CHANGED);
    throw error;
  }
}

export function dispatchedPullRequestClose(
  dispatcher: CorePullRequestDispatcher,
  resolveCaller: LazyCaller,
  projectId: string,
): (repoPath: string, prNumber: number, comment?: string) => Promise<void> {
  return (repoPath, prNumber, comment) =>
    closePullRequestForIpc(dispatcher, resolveCaller, {
      projectId,
      repoId: undefined,
      repoPath,
      prNumber,
      comment,
    });
}
