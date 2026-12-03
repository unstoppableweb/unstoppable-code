import type { IpcRendererEvent } from 'electron';
import type { PreloadIpcRenderer } from '../ipc-router';
import {
  VoiceCallCapabilitiesSchema,
  VoiceCallEventSchema,
} from '@canopy/protocol/remote-control';
import { IPC_CHANNELS, type VoiceCallApi } from '@canopy/desktop-shared/types';
import {
  isVoiceMediaCommand,
  type VoiceMediaEvent,
} from '@canopy/desktop-shared/voice-call/media-channels';
import type { VoiceLocalRequest } from '@canopy/desktop-shared/voice-call/local-call';

/**
 * The `window.postMessage` type that hands the speech workers' two ports to
 * the page; a preload cannot pass MessagePorts through contextBridge.
 */
export const VOICE_CALL_PORTS_MESSAGE = 'canopy-voice-call-ports';

const CALL_ID = /^[A-Za-z0-9_-]{16,64}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function createVoiceCallApi(
  ipcRenderer: PreloadIpcRenderer,
): VoiceCallApi {
  const request = (body: VoiceLocalRequest): Promise<unknown> =>
    ipcRenderer.invoke(IPC_CHANNELS.voiceCallLocal, body);

  // The ports arrive with a media message; forward them to this window's
  // page, which is the only listener for this message type. Only while
  // the page listens for media commands, so a window (or a build) without
  // voice mode never forwards anything.
  const forwardPorts = (event: IpcRendererEvent, message: unknown): void => {
    if (
      isRecord(message) &&
      message.type === 'ports' &&
      event.ports.length === 2
    )
      // To this same window only; a file:// page has an opaque origin, so
      // the target is `*` and the page checks the message's source.
      window.postMessage({ type: VOICE_CALL_PORTS_MESSAGE }, '*', [
        ...event.ports,
      ]);
  };
  let mediaListeners = 0;

  return {
    async capabilities() {
      return VoiceCallCapabilitiesSchema.parse(
        await request({ op: 'capabilities' }),
      );
    },
    async start(target) {
      const result = await request({ op: 'start', target });
      if (
        !isRecord(result) ||
        typeof result.callId !== 'string' ||
        !CALL_ID.test(result.callId)
      )
        throw new Error('Voice mode did not start.');
      return { callId: result.callId };
    },
    async retarget(callId, target) {
      await request({ op: 'retarget', callId, target });
    },
    async reportHomeSend(callId, outcome) {
      await request({ op: 'home-send', callId, outcome });
    },
    async stop(callId) {
      await request({ op: 'stop', callId });
    },
    async control(callId, action) {
      await request({ op: 'control', callId, action });
    },
    async answerHandoff(callId, handoffId, send) {
      await request({
        op: 'handoff',
        callId,
        handoffId,
        action: send ? 'confirm' : 'decline',
      });
    },
    onEvent(callback) {
      const handler = (_event: IpcRendererEvent, payload: unknown): void => {
        const parsed = VoiceCallEventSchema.safeParse(payload);
        if (parsed.success) callback(parsed.data);
      };
      ipcRenderer.on(IPC_CHANNELS.voiceCallLocalEvent, handler);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.voiceCallLocalEvent, handler);
      };
    },
    onMediaCommand(callback) {
      const handler = (_event: IpcRendererEvent, payload: unknown): void => {
        if (isVoiceMediaCommand(payload)) callback(payload);
      };
      if (mediaListeners === 0)
        ipcRenderer.on(IPC_CHANNELS.voiceCallLocalMedia, forwardPorts);
      mediaListeners += 1;
      ipcRenderer.on(IPC_CHANNELS.voiceCallLocalMedia, handler);
      let subscribed = true;
      return () => {
        if (!subscribed) return;
        subscribed = false;
        ipcRenderer.removeListener(IPC_CHANNELS.voiceCallLocalMedia, handler);
        mediaListeners -= 1;
        if (mediaListeners === 0)
          ipcRenderer.removeListener(
            IPC_CHANNELS.voiceCallLocalMedia,
            forwardPorts,
          );
      };
    },
    reportMedia(event: VoiceMediaEvent) {
      ipcRenderer.send(IPC_CHANNELS.voiceCallLocalMediaEvent, event);
    },
  };
}
