// Preserve the IPC captures' local Git shim and command log. The bundled
// worker and its actual Git effects run in git-worktree-golden.test.ts.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime';
import { createRecordedWorkerGitHosts } from '@canopy/core-runtime/node/git';
import { createWorktreeRemovalCoordinator } from '@canopy/core-runtime/node/git/safe-worktree-removal';
import { CANOPY_IN_PROCESS_WORKER_TARGET_ID } from '@canopy/protocol/canopy-core';
import { WorktreePruneRequired } from '../../canopy-runtime/worktree-prune-required';
import type { RepositoryCreationEffect } from '../../canopy-runtime/worker-git-repository-creation-binding';
import type {
  WorkerGitCheckoutScope,
  WorkerGitRecordedRepositoryScope,
} from '@canopy/protocol/canopy-core';
import * as git from '../../lib/git';
import { getDataDir } from '../../lib/paths';

export async function sendRepositoryCreation(
  _id: string,
  staged: RepositoryCreationEffect,
): Promise<void> {
  if (staged.operation === 'worker.git.repository.initialize') {
    const { effect } = staged;
    return effect.kind === 'empty'
      ? git.initGitRepo(effect.directory)
      : git.initLocalRepo(effect.directory, effect.name);
  }
  const { effect } = staged;
  return effect.kind === 'clone'
    ? git.cloneRepo(effect.url, effect.destination, effect)
    : git.cloneRepoWithLiveProgress(effect.url, effect.destination, effect);
}

// Exercise the worker's record, directory and Git identity checks. Only a
// failed Git command after those checks can trigger its folder fallback.
const os = hostPlatformOperatingSystem();
const worktreeRemoval = createWorktreeRemovalCoordinator({ platform: os });
export async function sendWorktreeRemove(
  scope: WorkerGitCheckoutScope,
  repository: string,
  expectedCheckoutName: string,
  { rollbackCreated = false }: { rollbackCreated?: boolean } = {},
): Promise<void> {
  const unexpected = (): never => {
    throw new Error('Unexpected Git command');
  };
  const authorityId = 'local-desktop';
  const { worktreeWrite } = createRecordedWorkerGitHosts({
    dataRoot: getDataDir(),
    authorityId,
    recordsTargetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
    os,
    arch: process.arch,
    git: { read: unexpected, selectExecutable: unexpected },
    worktreeRemoval,
    writes: {
      async run(write, cwd, _environment, signal) {
        if (write.kind !== 'worktree-remove') return unexpected();
        const { stdout } = await promisify(execFile)(
          'git',
          ['worktree', 'remove', '--force', '--', write.path],
          { cwd, signal },
        );
        return { exitCode: 0, stdout };
      },
    },
  });
  const port = await worktreeWrite.resolve(
    scope,
    {
      requestId: 'source-change',
      caller: {
        principalId: 'core',
        clientInstanceId: 'desktop-core-git',
        authorityId,
        interfaceKind: 'desktop',
        grants: ['worker.git.worktree.write'],
      },
      metadata: {},
      signal: new AbortController().signal,
      execution: {
        childEnvironment: {},
        gitCleanup: { repository, expectedCheckoutName, rollbackCreated },
      },
    },
    'remove',
  );
  try {
    await port.remove();
  } catch (error) {
    const details =
      error instanceof CanopyOperationError ? error.payload.details : undefined;
    if (
      details &&
      typeof details === 'object' &&
      !Array.isArray(details) &&
      details.checkoutRemoved === true
    )
      throw new WorktreePruneRequired();
    throw error;
  }
}

export function sendWorktreePrune(
  _scope: WorkerGitRecordedRepositoryScope,
  repository: string,
): Promise<void> {
  return git.pruneWorktrees(repository);
}
