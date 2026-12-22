import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  CheckWorktreeRemovalAdmissionRequest,
  CheckWorktreeRemovalAdmissionResponse,
} from '@canopy/desktop-shared/types';
import {
  CORE_WORKTREE_REMOVAL_ADMISSION_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDataDir, isSameDataRoot } from './paths';

/*
 * `worktree:check-removal-admission` on core-daemon (CAN-9912 L6 row 67):
 * previews CAN-5158 worktree removal source admission through
 * `core.worktree.removalAdmission.check` as the launching desktop's proven
 * peer. Read-only: writes nothing, reserves nothing, and takes no mutation
 * fence.
 *
 * Unavailable daemon: the read rejects. There is no in-process fallback.
 */

/** Every desktop platform routes; nothing here is POSIX-only. */
export const DAEMON_WORKTREE_REMOVAL_ADMISSION_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** A stalled daemon fails the admission check rather than hanging removal UI. */
export const DAEMON_WORKTREE_REMOVAL_ADMISSION_CALL_TIMEOUT_MS = 15_000;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonWorktreeRemovalAdmission(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_WORKTREE_REMOVAL_ADMISSION_PLATFORMS[platform] &&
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
          'core-daemon did not answer the worktree removal admission check in time.',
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

/** Checks read-only worktree removal source admission on core-daemon. */
export function checkWorktreeRemovalAdmissionInDaemon(
  request: CheckWorktreeRemovalAdmissionRequest,
): Promise<CheckWorktreeRemovalAdmissionResponse> {
  if (!selectDaemonWorktreeRemovalAdmission()) {
    return Promise.reject(
      new Error(
        'Worktree removal admission is not routed to core-daemon here.',
      ),
    );
  }
  const signal = AbortSignal.any([
    owner.signal,
    AbortSignal.timeout(DAEMON_WORKTREE_REMOVAL_ADMISSION_CALL_TIMEOUT_MS),
  ]);
  return withinBound(
    (async (): Promise<CheckWorktreeRemovalAdmissionResponse> => {
      const context = await getElectronDaemonFilesContext();
      if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
        throw new Error(
          'core-daemon serves another data root; refusing worktree removal admission check.',
        );
      }
      const caller: CanopyCallerDescriptor = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:worktree-removal-admission',
        authorityId: context.authorityId,
        interfaceKind: 'desktop',
        grants: [CORE_WORKTREE_REMOVAL_ADMISSION_GRANTS.read],
      };
      const { client } = await getElectronDaemonConnections().get(
        caller,
        owner.signal,
      );
      return await client.query(
        'core.worktree.removalAdmission.check',
        {
          workspaceId: request.workspaceId,
          worktreeIds: request.worktreeIds,
          ...(request.expectedKind !== undefined
            ? { expectedKind: request.expectedKind }
            : {}),
        },
        { signal },
      );
    })(),
    signal,
  );
}
