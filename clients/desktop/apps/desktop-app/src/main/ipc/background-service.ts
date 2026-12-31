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
    (event) =>
      retryDesktopDaemonFilesConnection(event.sender, resolveCaller(event)),
  );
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
    const remoteChanged =
      projectRemoteBackgroundService(previous) ||
      projectRemoteBackgroundService(status);
    previous = status;
    sendToAllWindows(IPC_CHANNELS.backgroundServiceStatusChanged, status);
    if (remoteChanged)
      scheduleDesktopStructureChanged('structural.background-service');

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
  const stopSelfCustody = onDaemonSelfCustodyChanged((own, id) =>
    health.noteOwnLogin(own, id),
  );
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
