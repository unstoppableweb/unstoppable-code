import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type {
  CoreWorkspaceExistingWorktreeJoinOptionsListParams,
  CoreWorkspaceExistingWorktreeJoinOptionsListResult,
} from '@canopy/protocol/canopy-core';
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
 * `core.workspace.existingWorktreeJoinOptions.list` (CAN-9912).
 *
 * IPC and App Advisor use this route on macOS, Linux, and Windows.
 */
export const DAEMON_EXISTING_WORKTREE_JOIN_OPTIONS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const OP_LIST = 'core.workspace.existingWorktreeJoinOptions.list' as const;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonExistingWorktreeJoinOptions(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_EXISTING_WORKTREE_JOIN_OPTIONS_PLATFORMS[platform] === true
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
      "The app's background service does not support listing worktree join options.",
    retry: { kind: 'never' },
  });
}

export type DaemonExistingWorktreeJoinOptionsClient = Pick<
  ElectronDaemonClient,
  'instruction' | 'manifest' | 'signal' | 'identity' | 'close'
> & {
  query(
    operation: typeof OP_LIST,
    params: CoreWorkspaceExistingWorktreeJoinOptionsListParams,
    options?: {
      readonly metadata?: { readonly deadlineAt?: string };
      readonly signal?: AbortSignal;
    },
  ): Promise<CoreWorkspaceExistingWorktreeJoinOptionsListResult>;
};

export interface DaemonExistingWorktreeJoinOptionsAccess {
  listOptions(
    params: CoreWorkspaceExistingWorktreeJoinOptionsListParams,
  ): Promise<CoreWorkspaceExistingWorktreeJoinOptionsListResult>;
  resetForTests(): void;
}

export function createDaemonExistingWorktreeJoinOptionsAccess<
  C extends DaemonExistingWorktreeJoinOptionsClient,
>(
  options: ElectronDaemonRouteSessionOptions<C>,
): DaemonExistingWorktreeJoinOptionsAccess {
  let routeSessions: ElectronDaemonRouteSessions<C> | null = null;
  const sessions = (): ElectronDaemonRouteSessions<C> =>
    (routeSessions ??= createElectronDaemonRouteSessions<C>(options));

  return {
    listOptions(
      params: CoreWorkspaceExistingWorktreeJoinOptionsListParams,
    ): Promise<CoreWorkspaceExistingWorktreeJoinOptionsListResult> {
      return sessions().run(OP_LIST, (session, callOptions) =>
        session.query(OP_LIST, params, callOptions),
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
    operations: [OP_LIST],
    clientInstanceId: 'electron-main:existing-worktree-join-options',
    grants: ['core.workspace.read'],
    selected: () => selectDaemonExistingWorktreeJoinOptions(),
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

const defaultAccess = createDaemonExistingWorktreeJoinOptionsAccess(
  createDefaultAccessOptions(),
);

export function queryDaemonExistingWorktreeJoinOptions(
  params: CoreWorkspaceExistingWorktreeJoinOptionsListParams,
): Promise<CoreWorkspaceExistingWorktreeJoinOptionsListResult> {
  return defaultAccess.listOptions(params);
}
