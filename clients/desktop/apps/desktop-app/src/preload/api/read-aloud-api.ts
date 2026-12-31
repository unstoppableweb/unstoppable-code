import type { IpcRendererEvent } from 'electron';
import type { PreloadIpcRenderer } from '../ipc-router';
import { IPC_CHANNELS, type VoiceApi } from '@canopy/desktop-shared/types';
import {
  READ_ALOUD_PORT_MESSAGE,
  isReadAloudEvent,
  type ReadAloudEvent,
} from '@canopy/desktop-shared/voice-call/read-aloud';

/** `window.api.voice.voiceModel`: `core.voice.model.*` (CAN-8467). */
export function createVoiceModelApi(
  ipcRenderer: PreloadIpcRenderer,
): VoiceApi['voiceModel'] {
  return {
    status: () => ipcRenderer.invoke(IPC_CHANNELS.voiceModel, { op: 'status' }),
    install: () =>
      ipcRenderer.invoke(IPC_CHANNELS.voiceModel, { op: 'install' }),
    cancel: () => ipcRenderer.invoke(IPC_CHANNELS.voiceModel, { op: 'cancel' }),
    remove: () => ipcRenderer.invoke(IPC_CHANNELS.voiceModel, { op: 'remove' }),
  };
}

/**
 * `window.api.voice.readAloud` (CAN-8467). A preload cannot pass a
 * MessagePort through contextBridge, so a session's audio port goes to
 * this window's page as a window message, which only the page's player
 * reads; state events go to the listeners.
 */
export function createReadAloudApi(
  ipcRenderer: PreloadIpcRenderer,
): VoiceApi['readAloud'] {
  const invoke = (body: unknown): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.voiceReadAloud, body);
  return {
    start: ({ sessionId, sentences, chat }) =>
      invoke({
        op: 'start',
        sessionId,
        sentences: [...sentences],
        ...(chat
          ? {
              chat: {
                projectId: chat.projectId,
                worktreeId: chat.worktreeId,
                chatId: chat.chatId,
              },
            }
          : {}),
      }),
    stop: (sessionId) => invoke({ op: 'stop', sessionId }),
    played: (sessionId) => invoke({ op: 'played', sessionId }),
    onEvent: (callback: (event: ReadAloudEvent) => void) => {
      const handler = (event: IpcRendererEvent, message: unknown): void => {
        if (!isReadAloudEvent(message)) return;
        if (message.type === 'port') {
          const [port] = event.ports;
          // To this same window only; a file:// page has an opaque origin,
          // so the target is `*` and the page checks the message's source.
          if (port)
            window.postMessage(
              { type: READ_ALOUD_PORT_MESSAGE, sessionId: message.sessionId },
              '*',
              [port],
            );
          return;
        }
        callback(message);
      };
      ipcRenderer.on(IPC_CHANNELS.voiceReadAloudEvent, handler);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.voiceReadAloudEvent, handler);
      };
    },
  };
}
