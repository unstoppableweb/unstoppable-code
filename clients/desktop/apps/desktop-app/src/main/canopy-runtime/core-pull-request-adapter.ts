import type {
  CorePullRequest,
  CorePullRequestCloseParams,
  CorePullRequestCreateParams,
  CorePullRequestGetParams,
  CorePullRequestUpdateParams,
  CorePullRequestMergeParams,
  CorePullRequestMergeQueueGetParams,
  CorePullRequestMergeQueueGetResult,
} from '@canopy/protocol/canopy-core';
import type {
  CanopyInstructionOptions,
  CanopyQueryOptions,
} from '@canopy/core-runtime';
import {
  createCorePullRequestHandlers,
  createCorePullRequestInstructionHandlers,
  type CorePullRequestHandlers,
  type CorePullRequestHost,
  type CorePullRequestInstructionHandlers,
  type PullRequestWriteReceipt,
} from '@canopy/core-runtime/node/github/core-pull-request';
import { createPullRequestReceipts } from '@canopy/core-runtime/node/github/pull-request-receipts';
import { isGitHubRepositoryRef } from '@canopy/core-runtime/node/github/pull-request-ids';
import { desktopGitHubRequestHandle } from '../github/request-handle';
import { getRemoteUrl } from '../lib/git';
import { parseGitHubRemote } from '../lib/github-pr';
import { IdentifierValidationError } from '../lib/identifier-validation-error';
import { isWritableScope } from '../lib/read-only-scope';
import { validateId, validateOptionalRepoId } from '../lib/validation';
import { readWorkspaceConfig } from '../lib/workspace-persistence';
import { recordedRepositoryPath } from '../lib/workspace-recorded-repo';

export interface CorePullRequestDispatcher {
  query(
    name: 'core.pullRequest.mergeQueue.get',
    params: CorePullRequestMergeQueueGetParams,
    options: CanopyQueryOptions,
  ): Promise<CorePullRequestMergeQueueGetResult>;
  instruction(
    name: 'core.pullRequest.merge',
    params: CorePullRequestMergeParams,
    options: CanopyInstructionOptions,
  ): Promise<CorePullRequest>;
  query(
    name: 'core.pullRequest.get',
    params: CorePullRequestGetParams,
    options: CanopyQueryOptions,
  ): Promise<CorePullRequest>;
  instruction(
    name: 'core.pullRequest.create',
    params: CorePullRequestCreateParams,
    options: CanopyInstructionOptions,
  ): Promise<CorePullRequest>;
  instruction(
    name: 'core.pullRequest.update',
    params: CorePullRequestUpdateParams,
    options: CanopyInstructionOptions,
  ): Promise<CorePullRequest>;
  instruction(
    name: 'core.pullRequest.close',
    params: CorePullRequestCloseParams,
    options: CanopyInstructionOptions,
  ): Promise<CorePullRequest>;
}

async function recordedPath(
  workspaceId: string,
  repoId: string | undefined,
): Promise<string | null> {
  try {
    validateId(workspaceId, 'workspaceId');
    validateOptionalRepoId(repoId, 'repoId');
  } catch (error) {
    if (error instanceof IdentifierValidationError) return null;
    throw error;
  }
  return recordedRepositoryPath(await readWorkspaceConfig(workspaceId), repoId);
}

export type DesktopPullRequestHandlers = Pick<
  CorePullRequestHandlers,
  'core.pullRequest.get' | 'core.pullRequest.mergeQueue.get'
>;

export type DesktopPullRequestInstructionHandlers = Pick<
  CorePullRequestInstructionHandlers,
  | 'core.pullRequest.close'
  | 'core.pullRequest.create'
  | 'core.pullRequest.merge'
  | 'core.pullRequest.update'
>;

export const desktopCorePullRequestHost: CorePullRequestHost = {
  github: desktopGitHubRequestHandle,
  resolveRepository: async ({ workspaceId, repoId }, access) => {
    if (access === 'write' && !isWritableScope(workspaceId)) return null;
    const repoPath = await recordedPath(workspaceId, repoId);
    if (repoPath === null) return null;
    const remoteUrl = await getRemoteUrl(repoPath);
    const remote = remoteUrl ? parseGitHubRemote(remoteUrl) : null;
    return remote && isGitHubRepositoryRef(remote.owner, remote.repo)
      ? remote
      : null;
  },
};

export function createCorePullRequestAdapter(): {
  queries: DesktopPullRequestHandlers;
  instructions: DesktopPullRequestInstructionHandlers;
} {
  const queries = createCorePullRequestHandlers(desktopCorePullRequestHost);
  const instructions = createCorePullRequestInstructionHandlers(
    desktopCorePullRequestHost,
    { receipts: createPullRequestReceipts<PullRequestWriteReceipt>() },
  );
  return {
    queries: {
      'core.pullRequest.get': queries['core.pullRequest.get'],
      'core.pullRequest.mergeQueue.get':
        queries['core.pullRequest.mergeQueue.get'],
    },
    instructions: {
      'core.pullRequest.close': instructions['core.pullRequest.close'],
      'core.pullRequest.create': instructions['core.pullRequest.create'],
      'core.pullRequest.merge': instructions['core.pullRequest.merge'],
      'core.pullRequest.update': instructions['core.pullRequest.update'],
    },
  };
}
