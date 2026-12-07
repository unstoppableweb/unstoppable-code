import { BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  type CodeGraphBuildStatusChangedEvent,
} from '@canopy/desktop-shared/types';
import { onElectronDaemonLeaseActive } from '../canopy-runtime/electron-daemon-access';
import { sendToWindow } from '../lib/window-send';
import {
  getCodeGraphSourceBuildState,
  observeCodeGraphBuildStatus,
} from './build-runner';
import type { DaemonCodeGraphBuildStatusHost } from './daemon-code-graph-build-status';

/*
 * Electron main's host for the daemon build-status source (CAN-9073): its
 * windows, its own build runner, and the daemon leases it follows again once
 * they are active after a reconnect. Main counts as building a worktree only
 * while its source build runs: a started build has shown building in every
 * window and always sends its own idle. A queued one may be a request waiting
 * behind a hidden repair or a drain, which sends nothing if it is cancelled,
 * and drains and hidden repairs send no idle of their own, so none of these
 * hold the daemon's idle back.
 */

function sendToEveryWindow(event: CodeGraphBuildStatusChangedEvent): void {
  for (const window of BrowserWindow.getAllWindows()) {
    sendToWindow(window, IPC_CHANNELS.codeGraphBuildStatusChanged, event);
  }
}

export const desktopDaemonCodeGraphBuildStatusHost: DaemonCodeGraphBuildStatusHost =
  {
    isMainBuilding: (key) => getCodeGraphSourceBuildState(key) === 'running',
    observeMain: observeCodeGraphBuildStatus,
    send: sendToEveryWindow,
    onLeaseActive: onElectronDaemonLeaseActive,
  };
