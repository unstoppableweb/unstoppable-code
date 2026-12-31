import { app, BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  type RunCommentsUpdatedEvent,
} from '@canopy/desktop-shared/types';
import {
  requestPublicationCommentPoll,
  startPublicationCommentRelay,
} from '../lib/daemon-publication-comment-route';
import { sendToWebContents } from '../lib/web-contents-send';

function broadcast(event: RunCommentsUpdatedEvent): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      sendToWebContents(
        window.webContents,
        IPC_CHANNELS.runsCommentsUpdated,
        event,
      );
    }
  }
}

class SharedRunCommentRelay {
  private stopRelay: (() => void) | null = null;
  private readonly onFocus = (): void => {
    void requestPublicationCommentPoll();
  };

  start(): void {
    if (this.stopRelay) return;
    this.stopRelay = startPublicationCommentRelay(broadcast);
    app.on('browser-window-focus', this.onFocus);
  }

  shutdown(): void {
    this.stopRelay?.();
    this.stopRelay = null;
    app.removeListener('browser-window-focus', this.onFocus);
  }
}

let instance: SharedRunCommentRelay | null = null;

export function getSharedRunCommentRelay(): SharedRunCommentRelay {
  instance ??= new SharedRunCommentRelay();
  return instance;
}
