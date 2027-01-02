import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  WorkerGitFetchParams,
  WorkerGitFetchResult,
  WorkerGitPullParams,
  WorkerGitPullResult,
} from '@canopy/protocol/canopy-core';
import type { CanopyInstructionOptions } from '@canopy/core-runtime';
import {
  createWorkerGitSyncWriteHandlers,
  type GitSyncWritePort,
  type WorkerGitSyncWriteHandlers,
  type WorkerGitSyncWriteHost,
} from '@canopy/core-runtime/node/git';
import {
  fetchOrigin,
  getCurrentBranch,
  getHeadCommitSha,
  hasAutostashEntry,
  hasUnmergedPaths,
  isRebaseInProgress,
  pullBranchFastForward,
  pullBranchRebase,
} from '../lib/git';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import { resolveSyncWriteCheckout } from './worker-git-adapter';

export interface WorkerGitSyncDispatcher {
  instruction(
    name: 'worker.git.fetch',
    params: WorkerGitFetchParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerGitFetchResult>;
  instruction(
    name: 'worker.git.pull',
    params: WorkerGitPullParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerGitPullResult>;
}

interface PullCapture {
  failure?: { readonly error: unknown };
}

const pullCapture = new AsyncLocalStorage<PullCapture>();

export function desktopGitSyncWritePort(repoPath: string): GitSyncWritePort {
  return {
    fetchOrigin: ({ prune }) =>
      fetchOrigin(repoPath, { prune, signal: new AbortController().signal }),
    currentBranch: () => getCurrentBranch(repoPath),
    head: () => getHeadCommitSha(repoPath),
    pullFastForward: (branch) => pullBranchFastForward(repoPath, branch),
    pullRebase: async (branch) => {
      try {
        await pullBranchRebase(repoPath, branch);
      } catch (error) {
        const capture = pullCapture.getStore();
        if (capture) capture.failure = { error };
        throw error;
      }
    },
    isRebaseInProgress: () => isRebaseInProgress(repoPath),
    hasAutostashEntry: () => hasAutostashEntry(repoPath),
    hasUnmergedPaths: () => hasUnmergedPaths(repoPath),
  };
}

export const desktopWorkerGitSyncWriteHost: WorkerGitSyncWriteHost<string> = {
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  resolveCheckout: (scope) => resolveSyncWriteCheckout(scope),
  port: (repoPath) => desktopGitSyncWritePort(repoPath),
};

export function createWorkerGitSyncWriteAdapter(
  host: WorkerGitSyncWriteHost<string> = desktopWorkerGitSyncWriteHost,
): WorkerGitSyncWriteHandlers {
  return createWorkerGitSyncWriteHandlers(host);
}

export async function pullForLegacyIpc(
  dispatcher: WorkerGitSyncDispatcher,
  params: WorkerGitPullParams,
  options: CanopyInstructionOptions,
): Promise<void> {
  const capture: PullCapture = {};
  const result = await pullCapture.run(capture, () =>
    dispatcher.instruction('worker.git.pull', params, options),
  );
  if (result.outcome === 'pulled') return;
  if (!capture.failure) throw new Error('The pull stopped on conflicts.');
  throw capture.failure.error;
}
