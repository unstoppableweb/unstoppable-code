import { BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { CodeGraphBuildStatusChangedEvent } from '@canopy/desktop-shared/types';
import {
  setCodeGraphBuildStatusListener,
  type CodeGraphBuildStatus,
} from '../code-graph/build-runner';
import { sendToWebContents } from '../lib/web-contents-send';

function splitBuildKey(
  key: string,
): { projectId: string; worktreeId: string } | null {
  const separatorIndex = key.lastIndexOf('/');
  if (separatorIndex <= 0 || separatorIndex === key.length - 1) {
    return null;
  }
  return {
    projectId: key.slice(0, separatorIndex),
    worktreeId: key.slice(separatorIndex + 1),
  };
}

function broadcastCodeGraphBuildStatus(
  key: string,
  status: CodeGraphBuildStatus,
): void {
  const parts = splitBuildKey(key);
  if (parts === null) {
    return;
  }
  const event: CodeGraphBuildStatusChangedEvent = {
    projectId: parts.projectId,
    worktreeId: parts.worktreeId,
    status,
  };
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      sendToWebContents(
        window.webContents,
        IPC_CHANNELS.codeGraphBuildStatusChanged,
        event,
      );
    }
  }
}

export function registerCodeGraphBuildStatusBroadcast(): void {
  setCodeGraphBuildStatusListener(broadcastCodeGraphBuildStatus);
}
