import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { CoreWorkspacePersonalUpgradeListResult } from '@canopy/protocol/canopy-core';
import type { PersonalProject } from '@canopy/protocol/organizations';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessionOptions,
  type ElectronDaemonRouteSessions,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getDaemonOwnerSession } from '../canopy-runtime/electron-daemon-owner';
import { getDataDir, isSameDataRoot } from './paths';

/**
 * Electron main's daemon route for `personal-organization-upgrade:list`
 * (CAN-9912).
 *
 * core-daemon serves `core.workspace.personalUpgrade.list` on macOS, Linux,
 * and Windows (`win32: true`) from its W5 workspace index, manifests, worktree
 * lists, and archived container roots. This route sends the query on main's
 * shared read session and fails closed with `unavailable` or
 * `capability_unavailable` with zero in-process fallback.
 */
export const DAEMON_PERSONAL_UPGRADE_LIST_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const OP_LIST = 'core.workspace.personalUpgrade.list' as const;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonPersonalUpgradeList(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_PERSONAL_UPGRADE_LIST_PLATFORMS[platform] === true
  );
}

function unavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

function notOfferedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "The app's background service does not support listing personal projects for upgrade.",
    retry: { kind: 'never' },
  });
}

export type DaemonPersonalUpgradeListClient = Pick<
  ElectronDaemonClient,
  'instruction' | 'manifest' | 'signal' | 'identity' | 'close'
> & {
  query(
    operation: typeof OP_LIST,
    params: Record<string, never>,
    options?: {
      readonly metadata?: { readonly deadlineAt?: string };
      readonly signal?: AbortSignal;
    },
  ): Promise<CoreWorkspacePersonalUpgradeListResult>;
};

export interface DaemonPersonalUpgradeListRoute {
  listPersonalProjects(signal?: AbortSignal): Promise<PersonalProject[]>;
  resetForTests(): void;
}

export function createDaemonPersonalUpgradeListRoute<
  C extends DaemonPersonalUpgradeListClient,
>(
  options: ElectronDaemonRouteSessionOptions<C>,
): DaemonPersonalUpgradeListRoute {
  let routeSessions: ElectronDaemonRouteSessions<C> | null = null;
  const sessions = (): ElectronDaemonRouteSessions<C> =>
    (routeSessions ??= createElectronDaemonRouteSessions<C>(options));

  return {
    async listPersonalProjects(
      signal?: AbortSignal,
    ): Promise<PersonalProject[]> {
      signal?.throwIfAborted();
      const result = await sessions().run(OP_LIST, (session, callOptions) => {
        const combinedSignal =
          signal && callOptions?.signal
            ? AbortSignal.any([signal, callOptions.signal])
            : (signal ?? callOptions?.signal);
        return session.query(
          OP_LIST,
          {},
          {
            ...callOptions,
            ...(combinedSignal ? { signal: combinedSignal } : {}),
          },
        );
      });
      signal?.throwIfAborted();
      return result.projects.map((project) => ({
        workspaceId: project.workspaceId,
        name: project.name,
        kind: project.kind,
      }));
    },
    resetForTests(): void {
      routeSessions?.resetForTests();
      routeSessions = null;
    },
  };
}

function createDefaultDaemonPersonalUpgradeListRouteOptions(): ElectronDaemonRouteSessionOptions<ElectronDaemonClient> {
  return {
    operations: [OP_LIST],
    clientInstanceId: 'electron-main:personal-upgrade-list',
    grants: ['core.workspace.read'],
    selected: () => selectDaemonPersonalUpgradeList(),
    unavailable: unavailableError,
    notOffered: notOfferedError,
    connections: getElectronDaemonConnections,
    filesContext: getElectronDaemonFilesContext,
    sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
    health: {
      isLatched: () => getElectronDaemonHealth().isLatched(),
      enableConsumer: () =>
        getElectronDaemonHealth().setConsumerEnabled('workspace_reads', true),
      noteFallback: (reason) =>
        getElectronDaemonHealth().noteFallback('workspace_reads', reason),
    },
    onLeaseActive: onElectronDaemonLeaseActive,
    adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
    isAnotherBuild: isAdmittedAnotherBuildDaemon,
  };
}

const defaultRoute = createDaemonPersonalUpgradeListRoute(
  createDefaultDaemonPersonalUpgradeListRouteOptions(),
);

export async function listDaemonPersonalProjects(
  signal?: AbortSignal,
): Promise<PersonalProject[]> {
  return defaultRoute.listPersonalProjects(signal);
}
