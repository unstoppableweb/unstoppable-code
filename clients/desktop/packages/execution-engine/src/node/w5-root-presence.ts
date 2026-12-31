import { resolve, win32 } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { PlatformProcessInspection } from '@canopy/core-runtime';
import { realpath } from 'node:fs/promises';
import {
  acquireW5RootPresence,
  W5RootPresenceBusyError,
  type W5RootPresence,
} from '@canopy/core-platform/w5-root-presence';

import { W5HostCohortRefusedError } from './w5-host-cohort';

export interface W5RootPresenceWindowsHost {
  readonly windowsProcessPath: string;
  readonly ownedChildPath: string;
}

const readOnlyRoots = new Set<string>();
const roots = new Map<string, Promise<W5RootPresence>>();
let configuredWindowsHost: W5RootPresenceWindowsHost | undefined;

function isQualifiedWindowsDrivePath(value: string): boolean {
  return (
    /^[A-Za-z]:\\/.test(value) &&
    !Array.from(value).some((character) => character.charCodeAt(0) < 32) &&
    win32.normalize(value) === value
  );
}

/**
 * Write-once Windows helper and owned-child addon host configuration for W5
 * root presence. Rejects empty, relative, unnormalized, or UNC paths and
 * survives `leaveW5RootPresenceSync()`.
 */
export function configureW5RootPresenceWindowsHost(
  host: W5RootPresenceWindowsHost,
): void {
  if (
    !isQualifiedWindowsDrivePath(host.windowsProcessPath) ||
    !isQualifiedWindowsDrivePath(host.ownedChildPath)
  ) {
    throw new Error(
      'W5 root presence Windows host requires normalized local drive paths.',
    );
  }
  if (configuredWindowsHost !== undefined) {
    if (
      configuredWindowsHost.windowsProcessPath === host.windowsProcessPath &&
      configuredWindowsHost.ownedChildPath === host.ownedChildPath
    )
      return;
    throw new Error(
      'W5 root presence Windows host is already configured with different paths.',
    );
  }
  configuredWindowsHost = Object.freeze({
    windowsProcessPath: host.windowsProcessPath,
    ownedChildPath: host.ownedChildPath,
  });
}

function captureConfiguredWindowsHost(): W5RootPresenceWindowsHost | undefined {
  const snapshot = configuredWindowsHost;
  if (hostOperatingSystem() === 'win32' && snapshot === undefined) {
    throw new Error('W5 root presence Windows host paths are not configured.');
  }
  return snapshot;
}

async function inspectSelf(
  windowsHostConfig: W5RootPresenceWindowsHost | undefined,
): Promise<PlatformProcessInspection> {
  const [platform, { createPlatformEndpointServices }] = await Promise.all([
    import('@canopy/core-platform/platform-services'),
    import('@canopy/core-platform/endpoints'),
  ]);
  const os = platform.hostPlatformOperatingSystem();
  if (os === 'win32' && windowsHostConfig === undefined) {
    throw new Error('W5 root presence Windows host paths are not configured.');
  }
  const host =
    os === 'win32' && windowsHostConfig !== undefined
      ? {
          windowsProcessPath: windowsHostConfig.windowsProcessPath,
          ownedChildPath: windowsHostConfig.ownedChildPath,
        }
      : {};
  return platform
    .hostPlatformServices(createPlatformEndpointServices(os), host)
    .supervision.inspectProcess({ pid: process.pid });
}

/** No lazy retry: a CLI that degraded to reads stays read-only for its lifetime. */
export async function restrictW5RootPresenceToReads(
  dataRoot: string,
): Promise<void> {
  readOnlyRoots.add(resolve(dataRoot));
  readOnlyRoots.add(await realpath(dataRoot).catch(() => resolve(dataRoot)));
}

// Joins still resolving their root; each settles once `roots` records it.
const registering = new Set<Promise<unknown>>();

async function registerJoin(
  dataRoot: string,
  kind: string,
  windowsHostConfig: W5RootPresenceWindowsHost | undefined,
): Promise<{
  readonly root: string;
  readonly pending: Promise<W5RootPresence>;
}> {
  const root = await realpath(dataRoot);
  if (readOnlyRoots.has(root))
    throw new W5HostCohortRefusedError('cohort-unavailable');
  let pending = roots.get(root);
  if (!pending) {
    pending = acquireW5RootPresence(root, 'host', kind, () =>
      inspectSelf(windowsHostConfig),
    );
    roots.set(root, pending);
  }
  return { root, pending };
}

/** Permanent host presence; historical-peer exclusion remains a separate step. */
export async function joinW5RootPresence(
  dataRoot: string,
  kind: string,
): Promise<void> {
  const windowsHostConfig = captureConfiguredWindowsHost();
  if (readOnlyRoots.has(resolve(dataRoot)))
    throw new W5HostCohortRefusedError('cohort-unavailable');
  const registration = registerJoin(dataRoot, kind, windowsHostConfig);
  registering.add(registration);
  let root: string;
  let pending: Promise<W5RootPresence>;
  try {
    ({ root, pending } = await registration);
  } finally {
    registering.delete(registration);
  }
  let presence: W5RootPresence;
  try {
    presence = await pending;
  } catch (error) {
    if (roots.get(root) === pending) roots.delete(root);
    if (error instanceof W5RootPresenceBusyError)
      throw new W5HostCohortRefusedError('maintenance-held', error);
    throw error;
  }
  // An uncertain acquired hold stays owned until drain; never orphan or reacquire it.
  if (!presence.isHeld()) throw new Error('W5 root presence lost.');
}

async function joinsRegistered(): Promise<void> {
  while (registering.size) await Promise.allSettled([...registering]);
}

/**
 * True while this process holds, or is still joining, host presence for the
 * root. Offline maintenance windows refuse such a caller (CAN-4498).
 */
export async function hasJoinedW5RootPresence(
  dataRoot: string,
): Promise<boolean> {
  await joinsRegistered();
  const root = await realpath(dataRoot).catch(() => resolve(dataRoot));
  // A join may have started while this resolved the root.
  await joinsRegistered();
  const pending = roots.get(root);
  if (!pending) return false;
  try {
    await pending;
    return true;
  } catch {
    return false;
  }
}

/** CLI beforeExit only: no outstanding asynchronous I/O remains. */
export function leaveW5RootPresenceSync(): void {
  const pending = [...roots.values()];
  roots.clear();
  // Settled joins close in this microtask, before another event-loop turn.
  for (const entry of pending)
    void entry.then(
      (presence) => presence.close(),
      () => {},
    );
}

/** Atomic-writer backstop reacquires after each natural CLI drain. */
export async function ensureW5RootPresence(): Promise<void> {
  captureConfiguredWindowsHost();
  const { getCanopyDataDir } = await import('../canopy-paths');
  await joinW5RootPresence(getCanopyDataDir(), 'lazy-writer');
}
