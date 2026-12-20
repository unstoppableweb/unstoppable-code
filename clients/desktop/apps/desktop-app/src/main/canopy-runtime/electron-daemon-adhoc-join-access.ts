import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type {
  CoreWorkspaceAdhocJoinOptionsListParams,
  CoreWorkspaceAdhocJoinOptionsListResult,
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
 * `core.workspace.adhocMultiRepoJoinOptions.list` (CAN-9912).
 *
 * Daemon-ready on macOS, Linux, and Windows (`win32: true`). Desktop IPC
 * wiring in `lib/adhoc-multi-repo-workspaces.ts` follows #14443 so no
 * hands-off file is edited in this slice.
 */
export const DAEMON_ADHOC_JOIN_OPTIONS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const OP_LIST = 'core.workspace.adhocMultiRepoJoinOptions.list' as const;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonAdhocJoinOptions(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null && DAEMON_ADHOC_JOIN_OPTIONS_PLATFORMS[platform] === true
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
      "The app's background service does not support listing join options.",
    retry: { kind: 'never' },
  });
}

export type DaemonAdhocJoinOptionsClient = Pick<
  ElectronDaemonClient,
  'instruction' | 'manifest' | 'signal' | 'identity' | 'close'
> & {
  query(
    operation: typeof OP_LIST,
    params: CoreWorkspaceAdhocJoinOptionsListParams,
    options?: {
      readonly metadata?: { readonly deadlineAt?: string };
      readonly signal?: AbortSignal;
    },
  ): Promise<CoreWorkspaceAdhocJoinOptionsListResult>;
};

export interface DaemonAdhocJoinOptionsAccess {
  listOptions(
    sourceWorkspaceId: string,
  ): Promise<CoreWorkspaceAdhocJoinOptionsListResult>;
  resetForTests(): void;
}

export function createDaemonAdhocJoinOptionsAccess<
  C extends DaemonAdhocJoinOptionsClient,
>(options: ElectronDaemonRouteSessionOptions<C>): DaemonAdhocJoinOptionsAccess {
  let routeSessions: ElectronDaemonRouteSessions<C> | null = null;
  const sessions = (): ElectronDaemonRouteSessions<C> =>
    (routeSessions ??= createElectronDaemonRouteSessions<C>(options));

  return {
    listOptions(
      sourceWorkspaceId: string,
    ): Promise<CoreWorkspaceAdhocJoinOptionsListResult> {
      return sessions().run(OP_LIST, (session, callOptions) =>
        session.query(OP_LIST, { sourceWorkspaceId }, callOptions),
      );
    },
    resetForTests(): void {
      routeSessions?.resetForTests();
      routeSessions = null;
    },
  };
}

function createDefaultDaemonAdhocJoinOptionsAccessOptions(): ElectronDaemonRouteSessionOptions<ElectronDaemonClient> {
  return {
    operations: [OP_LIST],
    clientInstanceId: 'electron-main:adhoc-join-options',
    grants: ['core.workspace.read'],
    selected: () => selectDaemonAdhocJoinOptions(),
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

const defaultAccess = createDaemonAdhocJoinOptionsAccess(
  createDefaultDaemonAdhocJoinOptionsAccessOptions(),
);

export function queryDaemonAdhocMultiRepoJoinOptions(
  sourceWorkspaceId: string,
): Promise<CoreWorkspaceAdhocJoinOptionsListResult> {
  return defaultAccess.listOptions(sourceWorkspaceId);
}
