import { app, webContents, type WebContents } from 'electron';
import { is } from '@electron-toolkit/utils';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { restoreStartupEnvironmentForRelaunch } from '@canopy/execution-engine/pipelines/config-paths';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { UnsavedCloseGuard } from '../lifecycle/unsaved-close-guard';
import { lookUpSelection } from '../lib/look-up-selection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { onIpcMessage, registerIpcHandler } from './register';
import { requestAlignmentFeedback } from '../lib/alignment-feedback';
import { desktopRunId, workspaceStartup } from '../lib/workspace-startup';

export interface AppWindowUnsavedCloseOptions {
  guard: Pick<
    UnsavedCloseGuard,
    'setDirty' | 'isDirty' | 'handleShown' | 'handleDecision'
  >;
  isMainWindowSender: (sender: WebContents) => boolean;
}

function readConfirmCloseResponse(
  value: unknown,
):
  | { requestId: string; kind: 'shown' }
  | { requestId: string; kind: 'decided'; proceed: boolean }
  | null {
  if (typeof value !== 'object' || value === null) return null;
  const requestId: unknown = Reflect.get(value, 'requestId');
  const kind: unknown = Reflect.get(value, 'kind');
  if (typeof requestId !== 'string' || requestId.length === 0) return null;
  if (kind === 'shown') return { requestId, kind };
  if (kind !== 'decided') return null;
  const proceed: unknown = Reflect.get(value, 'proceed');
  if (typeof proceed !== 'boolean') return null;
  return { requestId, kind, proceed };
}

export function registerAppWindowHandlers(
  onStartupUnlocked: () => void,
  unsavedClose?: AppWindowUnsavedCloseOptions,
): void {
  registerIpcHandler<[], boolean>(IPC_CHANNELS.appWindowReload, (event) => {
    const sender = event.sender;
    if (sender.isDestroyed()) {
      return false;
    }

    setTimeout(() => {
      if (!sender.isDestroyed()) {
        sender.reloadIgnoringCache();
      }
    }, 0);

    return true;
  });

  registerIpcHandler<[], boolean>(IPC_CHANNELS.appWindowRestart, () => {
    if (is.dev) {
      return false;
    }

    if (unsavedClose?.guard.isDirty()) {
      return false;
    }

    setTimeout(() => {
      restoreStartupEnvironmentForRelaunch();
      app.relaunch();
      app.quit();
    }, 0);

    return true;
  });

  registerIpcHandler<[], void>(
    IPC_CHANNELS.appWindowLookUpSelection,
    (event) => {
      lookUpSelection(
        event.sender,
        webContents.getFocusedWebContents(),
        hostPlatformOperatingSystem(),
      );
    },
  );

  onIpcMessage<[]>(IPC_CHANNELS.appWindowAlignmentFeedback, (event) => {
    if (
      hostPlatformOperatingSystem() !== 'darwin' ||
      event.sender.isDestroyed() ||
      event.senderFrame !== event.sender.mainFrame ||
      event.sender !== webContents.getFocusedWebContents()
    )
      return;
    requestAlignmentFeedback();
  });

  registerIpcHandler<[], void>(IPC_CHANNELS.appStartupUnlocked, () => {
    onStartupUnlocked();
  });

  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.appWindowSetUnsavedChanges,
    (event, dirty) => {
      if (!unsavedClose || typeof dirty !== 'boolean') return;
      if (!unsavedClose.isMainWindowSender(event.sender)) return;
      unsavedClose.guard.setDirty(dirty);
    },
  );

  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.appWindowConfirmCloseResponse,
    (event, value) => {
      if (!unsavedClose) return;
      if (!unsavedClose.isMainWindowSender(event.sender)) return;
      const response = readConfirmCloseResponse(value);
      if (!response) return;
      if (response.kind === 'shown') {
        unsavedClose.guard.handleShown(response.requestId);
        return;
      }
      unsavedClose.guard.handleDecision(response.requestId, response.proceed);
    },
  );

  registerIpcHandler<[], { composerRunId: string; serviceFailed: boolean }>(
    IPC_CHANNELS.appWorkspaceStartupWait,
    async () => {
      await workspaceStartup.wait();
      const { handoff } = getElectronDaemonHealth().getStatus();
      return {
        composerRunId: desktopRunId,
        serviceFailed: handoff !== undefined,
      };
    },
  );
}
