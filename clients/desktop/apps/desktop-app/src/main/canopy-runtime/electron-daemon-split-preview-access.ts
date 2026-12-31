import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_WORKSPACE_SPLIT_TEMPORARY_GRANTS,
  type CoreWorkspaceSplitTemporaryApproveDestructiveParams,
  type CoreWorkspaceSplitTemporaryApproveDestructiveResult,
  type CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalParams,
  type CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalResult,
  type CoreWorkspaceSplitTemporaryPreviewParams,
  type CoreWorkspaceSplitTemporaryPreviewResult,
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
 * `core.workspace.splitTemporary.{preview,approveDestructive,consumeDestructiveApproval}`
 * (CAN-9912).
 *
 * Routed to `core-daemon` on macOS, Linux, and Windows (`win32: true`) with
 * zero in-process fallback.
 */
export const DAEMON_SPLIT_TEMPORARY_PREVIEW_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_SPLIT_TEMPORARY_APPROVAL_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const OP_PREVIEW = 'core.workspace.splitTemporary.preview' as const;
const OP_APPROVE_DESTRUCTIVE =
  'core.workspace.splitTemporary.approveDestructive' as const;
const OP_CONSUME_DESTRUCTIVE_APPROVAL =
  'core.workspace.splitTemporary.consumeDestructiveApproval' as const;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonSplitTemporaryPreview(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_SPLIT_TEMPORARY_PREVIEW_PLATFORMS[platform] === true
  );
}

export function selectDaemonSplitTemporaryApproval(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_SPLIT_TEMPORARY_APPROVAL_PLATFORMS[platform] === true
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
      "The app's background service does not support previewing a project split.",
    retry: { kind: 'never' },
  });
}

export type DaemonSplitTemporaryPreviewClient = Pick<
  ElectronDaemonClient,
  'instruction' | 'manifest' | 'signal' | 'identity' | 'close'
> & {
  query(
    operation: typeof OP_PREVIEW,
    params: CoreWorkspaceSplitTemporaryPreviewParams,
    options?: {
      readonly metadata?: { readonly deadlineAt?: string };
      readonly signal?: AbortSignal;
    },
  ): Promise<CoreWorkspaceSplitTemporaryPreviewResult>;
};

export interface DaemonSplitTemporaryPreviewAccess {
  preview(
    params: CoreWorkspaceSplitTemporaryPreviewParams,
  ): Promise<CoreWorkspaceSplitTemporaryPreviewResult>;
  resetForTests(): void;
}

export function createDaemonSplitTemporaryPreviewAccess<
  C extends DaemonSplitTemporaryPreviewClient,
>(
  options: ElectronDaemonRouteSessionOptions<C>,
): DaemonSplitTemporaryPreviewAccess {
  let routeSessions: ElectronDaemonRouteSessions<C> | null = null;
  const sessions = (): ElectronDaemonRouteSessions<C> =>
    (routeSessions ??= createElectronDaemonRouteSessions<C>(options));

  return {
    preview(
      params: CoreWorkspaceSplitTemporaryPreviewParams,
    ): Promise<CoreWorkspaceSplitTemporaryPreviewResult> {
      return sessions().run(OP_PREVIEW, (session, callOptions) =>
        session.query(OP_PREVIEW, params, callOptions),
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
    operations: [OP_PREVIEW],
    clientInstanceId: 'electron-main:split-temporary-preview',
    grants: ['core.workspace.read'],
    selected: () => selectDaemonSplitTemporaryPreview(),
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

const defaultAccess = createDaemonSplitTemporaryPreviewAccess(
  createDefaultAccessOptions(),
);

export function queryDaemonSplitTemporaryPreview(
  params: CoreWorkspaceSplitTemporaryPreviewParams,
): Promise<CoreWorkspaceSplitTemporaryPreviewResult> {
  return defaultAccess.preview(params);
}

function approvalNotOfferedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "The app's background service does not support approving a destructive project split.",
    retry: { kind: 'never' },
  });
}

export type DaemonSplitTemporaryApprovalClient = Pick<
  ElectronDaemonClient,
  'instruction' | 'manifest' | 'signal' | 'identity' | 'close'
>;

export interface DaemonSplitTemporaryApprovalAccess {
  approveDestructive(
    params: CoreWorkspaceSplitTemporaryApproveDestructiveParams,
  ): Promise<CoreWorkspaceSplitTemporaryApproveDestructiveResult>;
  consumeDestructiveApproval(
    params: CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalParams,
  ): Promise<CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalResult>;
  resetForTests(): void;
}

export function createDaemonSplitTemporaryApprovalAccess<
  C extends DaemonSplitTemporaryApprovalClient,
>(
  options: ElectronDaemonRouteSessionOptions<C>,
): DaemonSplitTemporaryApprovalAccess {
  let routeSessions: ElectronDaemonRouteSessions<C> | null = null;
  const sessions = (): ElectronDaemonRouteSessions<C> =>
    (routeSessions ??= createElectronDaemonRouteSessions<C>(options));

  return {
    approveDestructive(
      params: CoreWorkspaceSplitTemporaryApproveDestructiveParams,
    ): Promise<CoreWorkspaceSplitTemporaryApproveDestructiveResult> {
      return sessions().run(OP_APPROVE_DESTRUCTIVE, (session, callOptions) =>
        session.instruction(OP_APPROVE_DESTRUCTIVE, params, callOptions),
      );
    },
    consumeDestructiveApproval(
      params: CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalParams,
    ): Promise<CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalResult> {
      return sessions().run(
        OP_CONSUME_DESTRUCTIVE_APPROVAL,
        (session, callOptions) =>
          session.instruction(
            OP_CONSUME_DESTRUCTIVE_APPROVAL,
            params,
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

function createDefaultApprovalAccessOptions(): ElectronDaemonRouteSessionOptions<ElectronDaemonClient> {
  return {
    operations: [OP_APPROVE_DESTRUCTIVE, OP_CONSUME_DESTRUCTIVE_APPROVAL],
    clientInstanceId: 'electron-main:split-temporary-approval',
    grants: [CORE_WORKSPACE_SPLIT_TEMPORARY_GRANTS.approveDestructive],
    selected: () => selectDaemonSplitTemporaryApproval(),
    unavailable: unavailableError,
    notOffered: approvalNotOfferedError,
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

const defaultApprovalAccess = createDaemonSplitTemporaryApprovalAccess(
  createDefaultApprovalAccessOptions(),
);

export function approveDaemonSplitTemporaryDestructiveOnDaemon(
  params: CoreWorkspaceSplitTemporaryApproveDestructiveParams,
): Promise<CoreWorkspaceSplitTemporaryApproveDestructiveResult> {
  return defaultApprovalAccess.approveDestructive(params);
}

export function consumeDaemonSplitTemporaryDestructiveApprovalOnDaemon(
  params: CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalParams,
): Promise<CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalResult> {
  return defaultApprovalAccess.consumeDestructiveApproval(params);
}
