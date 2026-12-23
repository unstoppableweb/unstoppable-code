import type { IpcMainInvokeEvent } from 'electron';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  IPC_CHANNELS,
  type WorktreesFileChangedEvent,
} from '@canopy/desktop-shared/types';
import type { BackgroundServiceStatus } from '@canopy/desktop-shared/lib/background-service-status';
import { projectRemoteBackgroundService } from '@canopy/protocol/remote-control/shell/background-service';
import { onDaemonMutationFenceReady } from '../canopy-runtime/daemon-split-lock-fences';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { onDaemonSelfCustodyChanged } from '../canopy-runtime/electron-daemon-owner';
import { retryDesktopDaemonFilesConnection } from '../canopy-runtime/electron-daemon-files-access';
import {
  securityPolicyItDetails,
  startSecurityToolDetection,
} from '../canopy-runtime/security-policy-diagnostics';
import { sendToAllWindows } from '../lib/window-send';
import { onDaemonPanelLayoutOwnerAdopted } from '../panels/daemon-panel-layout-route';
import { panelLayoutModePersistenceStore } from '../panels/layout-mode-persistence';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import { registerIpcHandler } from './register';

/**
 * The background service notice (CAN-5541): main's health status, its pushes
 * to every window, and Try again. Blocked for remote control: a window that
 * shows another computer reads Files through the bridge, never a daemon.
 * Remote controllers read the status from session snapshots (CAN-7061).
 */
export function registerBackgroundServiceHandlers(
  resolveCaller: (event: IpcMainInvokeEvent) => CanopyCallerDescriptor,
): () => void {
  const health = getElectronDaemonHealth();
  registerIpcHandler<[], BackgroundServiceStatus>(
    IPC_CHANNELS.backgroundServiceStatus,
    () => health.getStatus(),
  );
  registerIpcHandler<[], BackgroundServiceStatus>(
    IPC_CHANNELS.backgroundServiceRetry,
    // `resolveCaller` refuses an untrusted sender before any attempt.
    (event) =>
      retryDesktopDaemonFilesConnection(event.sender, resolveCaller(event)),
  );
  // Local text for IT: paths and signing identity never ride the status.
  registerIpcHandler<[], string | null>(
    IPC_CHANNELS.backgroundServiceItDetails,
    (event) => {
      resolveCaller(event);
      return securityPolicyItDetails();
    },
  );
  const stopSecurityToolDetection = startSecurityToolDetection(health);
  let previous = health.getStatus();
  let pending: ReturnType<typeof setTimeout> | undefined;
  const stopHealth = health.onStatusChanged((status) => {
    const wasHealthy = previous.state === 'ok';
    // Remote Control carries outages and the independent backup advisory.
    const remoteChanged =
      projectRemoteBackgroundService(previous) ||
      projectRemoteBackgroundService(status);
    previous = status;
    sendToAllWindows(IPC_CHANNELS.backgroundServiceStatusChanged, status);
    if (remoteChanged)
      scheduleDesktopStructureChanged('structural.background-service');

    // A snapshot can report host_unavailable between the Files reach and
    // preferences reattaching. If settings are held, give that session its
    // failed-get reuse window and cancel the pending refresh on a new loss.
    if (status.state !== 'ok') clearTimeout(pending);
    else if (!wasHealthy) {
      const invalidate = (): void =>
        sendToAllWindows(IPC_CHANNELS.worktreesFileChanged, {
          scope: 'all',
        } satisfies WorktreesFileChangedEvent);
      if (status.settingsHeld) pending = setTimeout(invalidate, 1_000);
      else invalidate();
    }
  });
  // CAN-10760: the person learns whose login a claimed service's chats use.
  const stopSelfCustody = onDaemonSelfCustodyChanged((own, id) =>
    health.noteOwnLogin(own, id),
  );
  // When a late panel-layout owner handover, late-settling offered session,
  // same-connection lease reacquisition, mutation-fence readiness, or queued
  // mode seed replay completes while background-service health is already
  // `ok`, notify mounted renderers so failed layout-mode and default-template
  // reads retry.
  const notifyMountedRenderersIfOk = (): void => {
    const current = health.getStatus();
    if (current.state === 'ok') {
      sendToAllWindows(IPC_CHANNELS.backgroundServiceStatusChanged, current);
    }
  };
  const stopPanelLayoutOwnerAdopted = onDaemonPanelLayoutOwnerAdopted(
    notifyMountedRenderersIfOk,
  );
  const stopMutationFenceReady = onDaemonMutationFenceReady(
    notifyMountedRenderersIfOk,
  );
  const stopPanelLayoutReplaySucceeded =
    panelLayoutModePersistenceStore.onPendingReplaySucceeded(
      notifyMountedRenderersIfOk,
    );
  return (): void => {
    stopSecurityToolDetection();
    stopPanelLayoutReplaySucceeded();
    stopMutationFenceReady();
    stopPanelLayoutOwnerAdopted();
    stopSelfCustody();
    stopHealth();
    clearTimeout(pending);
  };
}
