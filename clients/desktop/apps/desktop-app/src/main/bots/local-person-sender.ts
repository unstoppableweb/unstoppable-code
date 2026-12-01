/**
 * Whether an IPC call came from a page the person types in on this computer
 * (BOTS-25 phase 02c, R8-D02). Structural types keep this module free of
 * Electron, so `IpcMainInvokeEvent` and `BrowserWindow` fit and test doubles
 * need no casts.
 */

import { rendererContentsOf } from '../lib/renderer-surface';

interface SenderContents {
  readonly mainFrame: object;
}

interface SenderEvent {
  readonly sender: SenderContents;
  readonly senderFrame: object | null;
}

interface OwnAppWindow {
  isDestroyed(): boolean;
  readonly webContents: object;
}

/**
 * The live main frame of the page one of this computer's own app windows
 * shows (the main window, or the Orchestrator window's page, which lives in
 * a view that window hosts), never a bridge, another frame, the shell page
 * behind a hosted view or a destroyed window.
 */
export function isOwnAppWindowMainFrame(
  event: SenderEvent,
  windows: readonly (OwnAppWindow | null)[],
): boolean {
  try {
    return windows.some(
      (window) =>
        window !== null &&
        !window.isDestroyed() &&
        rendererContentsOf(window.webContents) === event.sender &&
        event.senderFrame !== null &&
        event.senderFrame === event.sender.mainFrame,
    );
  } catch {
    return false;
  }
}
