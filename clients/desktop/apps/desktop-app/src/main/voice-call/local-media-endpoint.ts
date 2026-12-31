import { ipcMain, type IpcMainEvent, type WebContents } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  isVoiceMediaEvent,
  type VoiceMediaEvent,
} from '@canopy/desktop-shared/voice-call/media-channels';
import type { VoiceMediaWindow } from './media-window';

/**
 * Desktop voice mode's media side: the app window that started it. The
 * window opens this computer's microphone (echo cancellation on), plays
 * speech on its speakers, and talks to the speech workers over the two
 * ports main hands it. Only that window's own messages are read, and the
 * call ends when the window goes away or reloads.
 */
export function createLocalMediaEndpoint(
  contents: WebContents,
): VoiceMediaWindow {
  const contentsId = contents.id;
  const listeners = new Set<(event: VoiceMediaEvent) => void>();
  const goneListeners = new Set<() => void>();
  let closed = false;

  const onIpc = (event: IpcMainEvent, payload: unknown): void => {
    if (event.sender.id !== contentsId || !isVoiceMediaEvent(payload)) return;
    for (const listener of listeners) listener(payload);
  };
  const gone = (): void => {
    if (closed) return;
    closed = true;
    ipcMain.removeListener(IPC_CHANNELS.voiceCallLocalMediaEvent, onIpc);
    contents.removeListener('destroyed', gone);
    contents.removeListener('did-start-navigation', onNavigation);
    contents.removeListener('render-process-gone', gone);
    for (const listener of goneListeners) listener();
    listeners.clear();
    goneListeners.clear();
  };
  // A reload or navigation of the window itself ends the call.
  const onNavigation = (
    details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
  ): void => {
    if (details.isMainFrame && !details.isSameDocument) gone();
  };
  ipcMain.on(IPC_CHANNELS.voiceCallLocalMediaEvent, onIpc);
  contents.once('destroyed', gone);
  contents.on('did-start-navigation', onNavigation);
  contents.once('render-process-gone', gone);

  return {
    send(command) {
      if (!closed && !contents.isDestroyed())
        contents.send(IPC_CHANNELS.voiceCallLocalMedia, command);
    },
    attachPorts(asr, tts) {
      if (!closed && !contents.isDestroyed())
        contents.postMessage(
          IPC_CHANNELS.voiceCallLocalMedia,
          { type: 'ports' },
          [asr, tts],
        );
    },
    onEvent(listener) {
      listeners.add(listener);
    },
    onGone(listener) {
      goneListeners.add(listener);
    },
    close() {
      // Stop playback and release the microphone before letting go.
      if (!closed && !contents.isDestroyed())
        contents.send(IPC_CHANNELS.voiceCallLocalMedia, {
          type: 'local-stop',
        });
      gone();
    },
  };
}
