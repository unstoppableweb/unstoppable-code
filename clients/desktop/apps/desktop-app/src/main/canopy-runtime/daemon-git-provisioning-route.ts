import { WorktreePruneRequired } from './worktree-prune-required';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type {
  CanopyHostExecution,
  WorkerGitCheckoutScope,
  WorkerGitRecordedRepositoryScope,
} from '@canopy/protocol/canopy-core';
import {
  coreCheckoutWriteCaller,
  coreGitSessionOwner,
} from './daemon-checkout-write-route';
import { daemonGitRequestExecution } from './daemon-git-environment';
import type { ElectronDaemonClient } from './electron-daemon-host';
import type { RepositoryCreationEffect } from './worker-git-repository-creation-binding';

export const DAEMON_GIT_PROVISIONING_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

// Only the command adapter can reach this session, after consuming its
// one-shot binding or matching the command-local checkout projection.
async function session(): Promise<{
  client: ElectronDaemonClient;
  authorityId: string;
}> {
  if (!DAEMON_GIT_PROVISIONING_PLATFORMS[hostPlatformOperatingSystem()])
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Git is unavailable on this platform.',
      retry: { kind: 'never' },
    });
  const { getElectronDaemonConnections, getElectronDaemonFilesContext } =
    await import('./electron-daemon-access');
  const { authorityId } = await getElectronDaemonFilesContext();
  const { client } = await getElectronDaemonConnections().get(
    { ...coreCheckoutWriteCaller, authorityId },
    coreGitSessionOwner.signal,
  );
  return { client, authorityId };
}

export async function sendRepositoryCreation(
  bindingId: string,
  staged: RepositoryCreationEffect,
): Promise<void> {
  const { client } = await session();
  const environment = daemonGitRequestExecution('repository-write');
  try {
    if (staged.operation === 'worker.git.repository.initialize') {
      await client.instruction(
        'worker.git.repository.initialize',
        { bindingId },
        {
          execution: {
            ...environment,
            gitCreation: { bindingId, ...staged.effect },
          },
        },
      );
      return;
    }
    const effect = staged.effect;
    const jobId =
      effect.kind === 'live-progress'
        ? (
            await import('../lib/daemon-clone-jobs-route')
          ).daemonCloneJobForSignal(effect.signal)
        : undefined;
    const execution: CanopyHostExecution = {
      ...environment,
      gitCreation: {
        kind: 'clone',
        bindingId,
        directory: effect.destination,
        url: effect.url,
        destinationCreatedByRequest:
          effect.kind === 'clone' &&
          effect.destinationCreatedByRequest === true,
        ...(jobId !== undefined && { jobId }),
      },
    };
    effect.signal?.throwIfAborted();
    // A tracked job's registry cancels its child. Keep waiting for close
    // before the owning job can remove the directory.
    await client.instruction(
      'worker.git.repository.clone',
      { bindingId },
      {
        execution,
        ...(jobId === undefined && effect.signal && { signal: effect.signal }),
      },
    );
  } catch (error) {
    if (!(error instanceof CanopyClientError)) throw error;
    const details = error.payload.details;
    if (details && typeof details === 'object' && !Array.isArray(details)) {
      if (
        staged.operation === 'worker.git.repository.clone' &&
        details.invalidRemoteHead === true
      ) {
        const { InvalidRemoteHeadCloneError } = await import('../lib/git');
        throw new InvalidRemoteHeadCloneError(
          staged.effect.destination,
          details.removed === true
            ? undefined
            : new Error('The checkout was preserved.'),
        );
      }
      if (typeof details.exitCode === 'number')
        throw Object.assign(new Error(error.message), {
          code: details.exitCode,
        });
    }
    throw new CanopyOperationError(error.payload);
  }
}

export async function sendWorktreeRemove(
  scope: WorkerGitCheckoutScope,
  repository: string,
  expectedCheckoutName: string,
  { rollbackCreated = false }: { rollbackCreated?: boolean } = {},
): Promise<void> {
  const { client, authorityId } = await session();
  try {
    await client.instruction(
      'worker.git.worktree.remove',
      { scope: { ...scope, authorityId } },
      {
        execution: {
          ...daemonGitRequestExecution('repository-write'),
          gitCleanup: { repository, expectedCheckoutName, rollbackCreated },
        },
      },
    );
  } catch (error) {
    const details =
      error instanceof CanopyClientError ? error.payload.details : undefined;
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

export async function sendWorktreePrune(
  scope: WorkerGitRecordedRepositoryScope,
  repository: string,
): Promise<void> {
  const { client, authorityId } = await session();
  await client.instruction(
    'worker.git.worktree.prune',
    { scope: { ...scope, authorityId } },
    {
      execution: {
        ...daemonGitRequestExecution('repository-write'),
        gitCleanup: { repository },
      },
    },
  );
}
