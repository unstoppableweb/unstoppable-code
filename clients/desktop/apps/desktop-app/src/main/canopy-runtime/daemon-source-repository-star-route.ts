/**
 * CAN-9907 L0-1: `core.integration.sourceRepository.star` runs on the core
 * daemon, which stars the build brand's repository with the bundled `gh`
 * under the user's own `gh` login. Main's in-process `core.integration`
 * handler keeps the caller-facing contract; its host's `starRepository` port
 * forwards here, and main no longer runs `gh` for it.
 *
 * No in-process fallback: an unselected host, an unreachable daemon, or a
 * daemon that does not serve the operation (the client refuses an operation
 * its manifest lacks) answers `failed`; the CLI's own refusals come back as
 * the outcomes the CLI produced in the daemon.
 *
 * Main's caller cancels connection setup and the reply; the daemon's `gh`
 * request is a PUT, so one that still completes after a cancel only repeats
 * an idempotent star. A daemon that accepts the request but never answers
 * is given STAR_REPLY_DEADLINE_MS (the `gh` request's own 10 s bound plus
 * slack) before main answers `failed`. The daemon names the repository it
 * starred; main reports `starred` only when that is its own build repository.
 *
 * win32: true; Windows main is a proven desktop peer (Ruling 03:43 Dec 12).
 */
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

/** Which hosts star the source repository on the daemon. */
export const DAEMON_SOURCE_REPOSITORY_STAR_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const owner = new AbortController();

/** How long main waits for the daemon's reply once the request is sent. */
export const STAR_REPLY_DEADLINE_MS = 20_000;

/** The daemon's typed refusal as the outcome the CLI gave it. */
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

/**
 * Starts `step` only if `signal` has not aborted, then settles with it or
 * rejects as soon as `signal` aborts. A step abandoned on abort still has its
 * own rejection observed, so none goes unhandled.
 */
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

/** Stars the build repository on the daemon. Never throws. */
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
    // The caller's cancel or the reply deadline, whichever comes first.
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
