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
