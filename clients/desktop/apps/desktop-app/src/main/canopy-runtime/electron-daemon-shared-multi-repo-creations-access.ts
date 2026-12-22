import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { SharedMultiRepoCreationStatus } from '@canopy/protocol/org-projects';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from './electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessionOptions,
  type ElectronDaemonRouteSessions,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { getDaemonOwnerSession } from './electron-daemon-owner';
import { getDataDir, isSameDataRoot } from '../lib/paths';

/**
 * Electron main's daemon access client for
 * `core.workspace.sharedMultiRepo.getCreation` and
 * `core.workspace.sharedMultiRepo.listCreations` (CAN-9912).
 *
 * Routed to `core-daemon` on macOS, Linux, and Windows (`win32: true`) from
 * `apps/desktop-app/src/main/ipc/org-shared-multi-repo.ts`, failing closed
 * without in-process fallback when the daemon or operation is unavailable.
 */
export const DAEMON_SHARED_MULTI_REPO_CREATIONS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const OP_GET_CREATION = 'core.workspace.sharedMultiRepo.getCreation' as const;
const OP_LIST_CREATIONS =
  'core.workspace.sharedMultiRepo.listCreations' as const;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonSharedMultiRepoCreations(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_SHARED_MULTI_REPO_CREATIONS_PLATFORMS[platform] === true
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
      "The app's background service does not support reading shared project creations.",
    retry: { kind: 'never' },
  });
}

export type DaemonSharedMultiRepoCreationsClient = Pick<
  ElectronDaemonClient,
  'instruction' | 'manifest' | 'signal' | 'identity' | 'close'
> & {
  query(
    operation: typeof OP_GET_CREATION,
    params: { readonly creationKey: string },
    options?: {
      readonly metadata?: { readonly deadlineAt?: string };
      readonly signal?: AbortSignal;
    },
  ): Promise<SharedMultiRepoCreationStatus | null>;
  query(
    operation: typeof OP_LIST_CREATIONS,
    params: { readonly limit?: number },
    options?: {
      readonly metadata?: { readonly deadlineAt?: string };
      readonly signal?: AbortSignal;
    },
  ): Promise<SharedMultiRepoCreationStatus[]>;
};

export interface DaemonSharedMultiRepoCreationsAccess {
  getCreation(
    creationKey: string,
  ): Promise<SharedMultiRepoCreationStatus | null>;
  listCreations(limit?: number): Promise<SharedMultiRepoCreationStatus[]>;
  resetForTests(): void;
}

export function createDaemonSharedMultiRepoCreationsAccess<
  C extends DaemonSharedMultiRepoCreationsClient,
>(
  options: ElectronDaemonRouteSessionOptions<C>,
): DaemonSharedMultiRepoCreationsAccess {
  let routeSessions: ElectronDaemonRouteSessions<C> | null = null;
  const sessions = (): ElectronDaemonRouteSessions<C> =>
    (routeSessions ??= createElectronDaemonRouteSessions<C>(options));

  return {
    getCreation(
      creationKey: string,
    ): Promise<SharedMultiRepoCreationStatus | null> {
      return sessions().run(OP_GET_CREATION, (session, callOptions) =>
        session.query(OP_GET_CREATION, { creationKey }, callOptions),
      );
    },
    listCreations(limit?: number): Promise<SharedMultiRepoCreationStatus[]> {
      return sessions().run(OP_LIST_CREATIONS, (session, callOptions) =>
        session.query(
          OP_LIST_CREATIONS,
          limit !== undefined ? { limit } : {},
          callOptions,
        ),
      );
    },
    resetForTests(): void {
      routeSessions?.resetForTests();
      routeSessions = null;
    },
  };
}

function createDefaultAccessOptions(): ElectronDaemonRouteSessionOptions<ElectronDaemonClient> {
  return {
    operations: [OP_GET_CREATION, OP_LIST_CREATIONS],
    clientInstanceId: 'electron-main:shared-multi-repo-creations',
    grants: ['core.workspace.read'],
    selected: () => selectDaemonSharedMultiRepoCreations(),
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

const defaultAccess = createDaemonSharedMultiRepoCreationsAccess(
  createDefaultAccessOptions(),
);

export function queryDaemonSharedMultiRepoGetCreation(
  creationKey: string,
): Promise<SharedMultiRepoCreationStatus | null> {
  return defaultAccess.getCreation(creationKey);
}

export function queryDaemonSharedMultiRepoListCreations(
  limit?: number,
): Promise<SharedMultiRepoCreationStatus[]> {
  return defaultAccess.listCreations(limit);
}
