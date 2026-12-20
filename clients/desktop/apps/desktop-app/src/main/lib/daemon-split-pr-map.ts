import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { SplitPrMap } from '@canopy/desktop-shared/types/github';
import {
  CORE_PULL_REQUEST_SPLIT_MAP_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDataDir, isSameDataRoot } from './paths';

/*
 * `github:split-pr-get-map` on core-daemon (CAN-9912 row 21): reads the
 * legacy split map (`workspace_split_maps`) through
 * `core.pullRequest.splitMap.read` as the launching desktop's proven peer.
 * Main's split executor stays the file's only writer
 * (`lib/split-pr-persistence.ts`), so a read after a write main finished sees
 * it.
 *
 * Unavailable daemon: the read rejects. There is no in-process fallback.
 *
 * Not wired yet: `ipc/github.ts` (open PRs #14443/#14622/#14725) still calls
 * `readSplitPrMap` in process; the route switches to this reader once those
 * land.
 */

/** Every desktop platform routes; nothing here is POSIX-only. */
export const DAEMON_SPLIT_PR_MAP_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** A stalled daemon fails the read after this rather than hanging the panel. */
export const DAEMON_SPLIT_PR_MAP_CALL_TIMEOUT_MS = 10_000;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonSplitPrMap(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_SPLIT_PR_MAP_PLATFORMS[platform] &&
    !getElectronDaemonHealth().isLatched()
  );
}

/** One owner for every call, so calls share one session. */
const owner = new AbortController();

function withinBound<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void =>
      reject(
        new Error('core-daemon did not answer the split map read in time.'),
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

/** Reads a worktree's split map on core-daemon; null when it has none. */
export function readSplitPrMapFromDaemon(
  projectId: string,
  worktreeId: string,
): Promise<SplitPrMap | null> {
  if (!selectDaemonSplitPrMap())
    return Promise.reject(
      new Error('The PR split map is not routed to core-daemon here.'),
    );
  const signal = AbortSignal.any([
    owner.signal,
    AbortSignal.timeout(DAEMON_SPLIT_PR_MAP_CALL_TIMEOUT_MS),
  ]);
  return withinBound(
    (async (): Promise<SplitPrMap | null> => {
      const context = await getElectronDaemonFilesContext();
      if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
        throw new Error('core-daemon serves another data root.');
      const caller: CanopyCallerDescriptor = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:pr-split-map',
        authorityId: context.authorityId,
        interfaceKind: 'desktop',
        grants: [CORE_PULL_REQUEST_SPLIT_MAP_GRANTS.read],
      };
      const { client } = await getElectronDaemonConnections().get(
        caller,
        owner.signal,
      );
      const result = await client.query(
        'core.pullRequest.splitMap.read',
        { projectId, worktreeId },
        { signal },
      );
      return result.map;
    })(),
    signal,
  );
}
