import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { WorktreePrStatus } from '@canopy/desktop-shared/types/github';
import {
  CORE_PULL_REQUEST_WORKTREE_STATUS_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDataDir, isSameDataRoot } from './paths';

/*
 * `github:get-pr-state` on core-daemon (CAN-9912 L6 row 16): reads live
 * read-only pull request status for a worktree through
 * `core.pullRequest.worktreeStatus.read` as the launching desktop's proven
 * peer. Main attaches its ephemeral in-memory PR creation and merge progress
 * feeds in `services/pr-service.ts`.
 *
 * Unavailable daemon: the read rejects. There is no in-process fallback.
 */

/** Every desktop platform routes; nothing here is POSIX-only. */
export const DAEMON_PR_WORKTREE_STATUS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** A stalled daemon fails the read after this rather than hanging the UI. */
export const DAEMON_PR_WORKTREE_STATUS_CALL_TIMEOUT_MS = 60_000;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonPrWorktreeStatus(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_PR_WORKTREE_STATUS_PLATFORMS[platform] &&
    !getElectronDaemonHealth().isLatched()
  );
}

/** One owner for every call, so calls share one session. */
const owner = new AbortController();

function withinBound<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void =>
      reject(
        new Error(
          'core-daemon did not answer the worktree PR status read in time.',
        ),
      );
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** Reads a worktree's live PR status on core-daemon; null when unavailable. */
export function readWorktreePrStatusFromDaemon(
  projectId: string,
  worktreeId: string,
): Promise<WorktreePrStatus | null> {
  if (!selectDaemonPrWorktreeStatus())
    return Promise.reject(
      new Error('The worktree PR status is not routed to core-daemon here.'),
    );
  const signal = AbortSignal.any([
    owner.signal,
    AbortSignal.timeout(DAEMON_PR_WORKTREE_STATUS_CALL_TIMEOUT_MS),
  ]);
  return withinBound(
    (async (): Promise<WorktreePrStatus | null> => {
      const context = await getElectronDaemonFilesContext();
      if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
        throw new Error('core-daemon serves another data root.');
      const caller: CanopyCallerDescriptor = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:pr-worktree-status',
        authorityId: context.authorityId,
        interfaceKind: 'desktop',
        grants: [CORE_PULL_REQUEST_WORKTREE_STATUS_GRANTS.read],
      };
      const { client } = await getElectronDaemonConnections().get(
        caller,
        owner.signal,
      );
      const result = await client.query(
        'core.pullRequest.worktreeStatus.read',
        { projectId, worktreeId },
        { signal },
      );
      return result.status;
    })(),
    signal,
  );
}
