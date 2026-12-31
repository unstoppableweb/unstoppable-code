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

export async function restrictW5RootPresenceToReads(
  dataRoot: string,
): Promise<void> {
  readOnlyRoots.add(resolve(dataRoot));
  readOnlyRoots.add(await realpath(dataRoot).catch(() => resolve(dataRoot)));
}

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
  if (!presence.isHeld()) throw new Error('W5 root presence lost.');
}

async function joinsRegistered(): Promise<void> {
  while (registering.size) await Promise.allSettled([...registering]);
}

export async function hasJoinedW5RootPresence(
  dataRoot: string,
): Promise<boolean> {
  await joinsRegistered();
  const root = await realpath(dataRoot).catch(() => resolve(dataRoot));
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

export function leaveW5RootPresenceSync(): void {
  const pending = [...roots.values()];
  roots.clear();
  for (const entry of pending)
    void entry.then(
      (presence) => presence.close(),
      () => {},
    );
}

export async function ensureW5RootPresence(): Promise<void> {
  captureConfiguredWindowsHost();
  const { getCanopyDataDir } = await import('../canopy-paths');
  await joinW5RootPresence(getCanopyDataDir(), 'lazy-writer');
}
