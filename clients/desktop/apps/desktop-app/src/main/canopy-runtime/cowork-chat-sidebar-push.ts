import type { ChatLifecycleWorkspaceType } from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { BrowserWindow } from 'electron';
import { getWorkspaceType } from '../lib/workspace-registry';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';

export function notifyCoworkSidebar(
  projectId: string,
  workspaceType: ChatLifecycleWorkspaceType = getWorkspaceType,
): void {
  try {
    if (workspaceType(projectId) !== 'cowork') return;
    for (const window of BrowserWindow.getAllWindows())
      try {
        if (!window.isDestroyed() && !isRemoteBridgeSender(window.webContents))
          window.webContents.send(IPC_CHANNELS.standaloneChatMetaUpdated, {
            projectId,
          });
      } catch {}
  } catch {}
}
