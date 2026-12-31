import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type {
  GitHubCliStarOutcome,
  GitHubRepositoryTarget,
} from '@canopy/core-runtime/node/github/core-integration';
import { CORE_INTEGRATION_GRANTS } from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { markUnreachable } from './electron-daemon-connection';

export const DAEMON_SOURCE_REPOSITORY_STAR_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const owner = new AbortController();

export const STAR_REPLY_DEADLINE_MS = 20_000;

export function outcomeOf(error: unknown): GitHubCliStarOutcome {
  const code =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload.code
      : undefined;
  return code === 'core.integration.githubCli.notInstalled'
    ? { kind: 'not-installed' }
    : code === 'core.integration.notAuthenticated'
      ? { kind: 'not-authenticated' }
      : { kind: 'failed', detail: String(error) };
}

function untilAborted<T>(
  step: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const cancelled = (): Error =>
    signal.reason instanceof Error
      ? signal.reason
      : new Error('The star was cancelled.');
  if (signal.aborted) return Promise.reject(cancelled());
  const promise = step();
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(cancelled());
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort);
    });
  });
}

export async function starSourceRepositoryOnDaemon(
  target: GitHubRepositoryTarget,
  { signal }: { readonly signal: AbortSignal },
): Promise<GitHubCliStarOutcome> {
  try {
    if (!DAEMON_SOURCE_REPOSITORY_STAR_PLATFORMS[hostPlatformOperatingSystem()])
      throw new Error('Daemon star is not selected.');
    const { authorityId } = await untilAborted(
      () =>
        getElectronDaemonFilesContext().catch((error: unknown) => {
          throw markUnreachable(error, 'host_unavailable');
        }),
      signal,
    );
    const { client } = await untilAborted(
      () =>
        getElectronDaemonConnections().get(
          {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:source-repository-star',
            authorityId,
            interfaceKind: 'desktop',
            grants: [CORE_INTEGRATION_GRANTS.star],
          },
          owner.signal,
        ),
      signal,
    );
    const reply = new AbortController();
    const cancel = (): void => reply.abort(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    const deadline = setTimeout(() => {
      reply.abort(new Error('The daemon did not answer the star in time.'));
    }, STAR_REPLY_DEADLINE_MS);
    deadline.unref?.();
    let repository: GitHubRepositoryTarget;
    try {
      if (signal.aborted) cancel();
      ({ repository } = await untilAborted(
        () =>
          client.instruction(
            'core.integration.sourceRepository.star',
            {},
            { signal: reply.signal },
          ),
        reply.signal,
      ));
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener('abort', cancel);
    }
    return repository.owner === target.owner && repository.repo === target.repo
      ? { kind: 'starred' }
      : { kind: 'failed', detail: 'The daemon starred another repository.' };
  } catch (error) {
    return outcomeOf(error);
  }
}
