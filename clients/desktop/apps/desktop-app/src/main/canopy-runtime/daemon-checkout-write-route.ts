import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  WORKER_GIT_GRANTS,
  type CanopyCallerDescriptor,
  type WorkerGitActionCancelParams,
  type WorkerGitActionCancelResult,
  type WorkerGitCheckoutCleanParams,
  type WorkerGitCheckoutFileRevertParams,
  type WorkerGitCheckoutPathsRemoveParams,
  type WorkerGitCheckoutPathsRestoreParams,
  type WorkerGitCheckoutResetParams,
  type WorkerGitCheckoutSnapshotRestoreParams,
  type WorkerGitCheckoutTurnRefPersistParams,
  type WorkerGitPatchApplyParams,
  type WorkerGitPatchApplyResult,
  type WorkerGitRemoteAttachParams,
} from '@canopy/protocol/canopy-core';
import type {
  DaemonGitWriteRequest,
  DaemonGitWriteRoute,
} from './daemon-git-write-route';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

type InstalledCheckoutWriteRoute = Pick<
  DaemonGitWriteRoute,
  | 'revertCheckoutFile'
  | 'attachRemote'
  | 'cancelGitAction'
  | 'restoreCheckoutSnapshot'
  | 'persistCheckoutTurnRef'
  | 'resetCheckout'
  | 'cleanCheckout'
  | 'restoreCheckoutPaths'
  | 'removeCheckoutPaths'
  | 'applyCheckoutPatch'
>;

let installed: InstalledCheckoutWriteRoute | undefined;

/**
 * A paired Remote Control controller's file revert this desktop cannot send
 * to its daemon (CAN-9912): refused, never run in process. The same kind as
 * the daemon's own refusal of the code (git-bridge-admission.ts), so one code
 * reads one way; `operation-codes.ts` gives the reply its copy.
 */
export function pairedRevertRefused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    code: 'worker.git.checkoutWrite.callerRefused',
    message: "A paired device can't revert this file now.",
    retry: { kind: 'never' },
  });
}

/**
 * A window file revert the daemon does not take (CAN-9912 L6 revert-file,
 * Ruling 08:20 Q1, Ruling 13:58): refused, never run in process.
 */
export function windowRevertRefused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: "Couldn't revert this file here.",
    retry: { kind: 'never' },
  });
}

/**
 * A checkout write refused before any effect, retryable as sent: the daemon
 * outage refusal (CAN-9912 Ruling 18:32) or the daemon's own unavailable
 * answer. A caller can hand it on typed, since it changed nothing.
 */
export function isCheckoutWriteUnsent(
  error: unknown,
): error is CanopyOperationError {
  return (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'unavailable' &&
    error.payload.retry.kind === 'same_request'
  );
}

/**
 * The owner of main's core Git session (`coreCheckoutWriteCaller`), the
 * runtime's and not any window's: aborted once when the app quits or exits
 * fatally. Paired controllers' Files writes reuse the same session (CAN-9912,
 * CAN-10106), so both pass this one owner.
 */
export const coreGitSessionOwner = new AbortController();

export const coreCheckoutWriteCaller: CanopyCallerDescriptor = {
  principalId: 'core',
  clientInstanceId: 'desktop-core-git',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [WORKER_GIT_GRANTS.write],
};

/** Composition installs the daemon checkout-write route (CAN-9912). */
export function installDaemonCheckoutWriteRoute(
  route: InstalledCheckoutWriteRoute,
): () => void {
  installed = route;
  return (): void => {
    if (installed === route) installed = undefined;
  };
}

export function routeWindowFileRevert(
  caller: CanopyCallerDescriptor,
  request: DaemonGitWriteRequest | undefined,
  params: WorkerGitCheckoutFileRevertParams,
): Promise<void> {
  return installed
    ? installed.revertCheckoutFile(
        { ...caller, grants: [WORKER_GIT_GRANTS.write] },
        request,
        params,
      )
    : Promise.reject(
        remoteBridgeOfCaller(caller)
          ? pairedRevertRefused()
          : windowRevertRefused(),
      );
}

export function routeWindowRemoteAttach(
  caller: CanopyCallerDescriptor,
  request: DaemonGitWriteRequest | undefined,
  params: WorkerGitRemoteAttachParams,
  direct: () => Promise<void>,
): Promise<void> {
  return installed
    ? installed.attachRemote(
        { ...caller, grants: [WORKER_GIT_GRANTS.write] },
        request,
        params,
        direct,
      )
    : direct();
}

export function routeWindowGitActionCancel(
  caller: CanopyCallerDescriptor,
  request: DaemonGitWriteRequest | undefined,
  params: WorkerGitActionCancelParams,
): Promise<WorkerGitActionCancelResult | null> {
  return installed
    ? installed.cancelGitAction(
        { ...caller, grants: [WORKER_GIT_GRANTS.write] },
        request,
        params,
      )
    : Promise.resolve(null);
}

export function routeCoreSnapshotRestore(
  params: WorkerGitCheckoutSnapshotRestoreParams,
  direct: () => Promise<void>,
): Promise<void> {
  return installed
    ? installed.restoreCheckoutSnapshot(coreCheckoutWriteCaller, params, direct)
    : direct();
}

export function routeCoreTurnRefPersist(
  params: WorkerGitCheckoutTurnRefPersistParams,
  direct: () => Promise<void>,
): Promise<void> {
  return installed
    ? installed.persistCheckoutTurnRef(coreCheckoutWriteCaller, params, direct)
    : direct();
}

export function routeCoreCheckoutReset(
  params: WorkerGitCheckoutResetParams,
  direct: () => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  return installed
    ? installed.resetCheckout(coreCheckoutWriteCaller, params, direct, signal)
    : direct();
}

export function routeCoreCheckoutClean(
  params: WorkerGitCheckoutCleanParams,
  direct: () => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  return installed
    ? installed.cleanCheckout(coreCheckoutWriteCaller, params, direct, signal)
    : direct();
}

export function routeCoreCheckoutPathsRestore(
  params: WorkerGitCheckoutPathsRestoreParams,
  direct: () => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  return installed
    ? installed.restoreCheckoutPaths(
        coreCheckoutWriteCaller,
        params,
        direct,
        signal,
      )
    : direct();
}

export function routeCoreCheckoutPathsRemove(
  params: WorkerGitCheckoutPathsRemoveParams,
  direct: () => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  return installed
    ? installed.removeCheckoutPaths(
        coreCheckoutWriteCaller,
        params,
        direct,
        signal,
      )
    : direct();
}

export function routeCorePatchApply(
  params: WorkerGitPatchApplyParams,
  direct: () => Promise<WorkerGitPatchApplyResult>,
  signal?: AbortSignal,
): Promise<WorkerGitPatchApplyResult> {
  return installed
    ? installed.applyCheckoutPatch(
        coreCheckoutWriteCaller,
        params,
        direct,
        signal,
      )
    : direct();
}
