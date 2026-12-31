import { join } from 'node:path';
import {
  BrowserWindow,
  ipcMain,
  session,
  type IpcMainEvent,
  type MessagePortMain,
} from 'electron';
import {
  VOICE_MEDIA_CHANNELS,
  isVoiceMediaEvent,
  type VoiceMediaCommand,
  type VoiceMediaEvent,
} from '@canopy/desktop-shared/voice-call/media-channels';

const MEDIA_PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(
  '<!doctype html><meta charset="utf-8"><title>Voice call</title>',
)}`;
/** An in-memory session shared by call windows: nothing persists. */
const MEDIA_PARTITION = 'voice-call-media';

let sessionPrepared = false;

/**
 * The call windows' session refuses every permission, so no call window can
 * open this computer's microphone, camera or anything else.
 */
function mediaSession(): Electron.Session {
  const media = session.fromPartition(MEDIA_PARTITION, { cache: false });
  if (!sessionPrepared) {
    sessionPrepared = true;
    media.setPermissionRequestHandler((_contents, _permission, callback) =>
      callback(false),
    );
    media.setPermissionCheckHandler(() => false);
    media.setDevicePermissionHandler(() => false);
  }
  return media;
}

export interface VoiceMediaWindow {
  send(command: VoiceMediaCommand): void;
  /** Hands the window its recognition and synthesis ports, once. */
  attachPorts(asr: MessagePortMain, tts: MessagePortMain): void;
  onEvent(listener: (event: VoiceMediaEvent) => void): void;
  onGone(listener: () => void): void;
  close(): void;
}

/** A hidden window holding one call's peer connection. */
export async function openVoiceMediaWindow(): Promise<VoiceMediaWindow> {
  const window = new BrowserWindow({
    show: false,
    width: 320,
    height: 240,
    skipTaskbar: true,
    focusable: false,
    webPreferences: {
      preload: join(__dirname, '../preload/voice-call-media.js'),
      session: mediaSession(),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  const contents = window.webContents;
  const contentsId = contents.id;
  // The page is an empty data: document; it never navigates or opens.
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => event.preventDefault());

  const listeners = new Set<(event: VoiceMediaEvent) => void>();
  const goneListeners = new Set<() => void>();
  const onIpc = (event: IpcMainEvent, payload: unknown): void => {
    if (event.sender.id !== contentsId || !isVoiceMediaEvent(payload)) return;
    for (const listener of listeners) listener(payload);
  };
  ipcMain.on(VOICE_MEDIA_CHANNELS.event, onIpc);
  let closed = false;
  const gone = (): void => {
    if (closed) return;
    closed = true;
    ipcMain.removeListener(VOICE_MEDIA_CHANNELS.event, onIpc);
    for (const listener of goneListeners) listener();
    listeners.clear();
    goneListeners.clear();
  };
  window.on('closed', gone);
  contents.on('render-process-gone', gone);

  await window.loadURL(MEDIA_PAGE);

  return {
    send(command) {
      if (!closed && !contents.isDestroyed())
        contents.send(VOICE_MEDIA_CHANNELS.command, command);
    },
    attachPorts(asr, tts) {
      if (!closed && !contents.isDestroyed())
        contents.postMessage(VOICE_MEDIA_CHANNELS.ports, null, [asr, tts]);
    },
    onEvent(listener) {
      listeners.add(listener);
    },
    onGone(listener) {
      goneListeners.add(listener);
    },
    close() {
      gone();
      if (!window.isDestroyed()) window.destroy();
    },
  };
}
