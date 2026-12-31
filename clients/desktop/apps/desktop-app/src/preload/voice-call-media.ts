import { ipcRenderer, type IpcRendererEvent } from 'electron';
import { VoiceAudioEngine } from '@canopy/desktop-shared/voice-call/audio-engine';
import {
  VOICE_MEDIA_CHANNELS,
  isVoiceMediaCommand,
  type VoiceMediaCommand,
  type VoiceMediaEvent,
} from '@canopy/desktop-shared/voice-call/media-channels';

/**
 * Preload for a phone call's hidden media window. It holds the call's one
 * WebRTC peer connection with the phone (Opus over DTLS-SRTP), and is the
 * only place that call's audio exists on this computer:
 *
 * - the phone's decoded audio is read off its track into bounded 16 kHz
 *   frames for the recognition worker (`VoiceAudioEngine`);
 * - synthesized phrases play into a Web Audio graph whose only output is the
 *   track sent back to the phone.
 *
 * It never opens this computer's microphone or speakers: the AudioContext
 * renders to no device, and the window's session refuses every permission.
 * It exposes nothing to the page and stores nothing.
 */

function report(event: VoiceMediaEvent): void {
  ipcRenderer.send(VOICE_MEDIA_CHANNELS.event, event);
}

let engine: VoiceAudioEngine | null = null;
let peer: RTCPeerConnection | null = null;
const pendingRemoteIce: RTCIceCandidateInit[] = [];

function audioEngine(): VoiceAudioEngine {
  engine ??= new VoiceAudioEngine({ output: 'stream', report });
  return engine;
}

/**
 * Chromium decodes a remote WebRTC track only while a media element renders
 * it. The element is muted, so it sends no sound to any speaker.
 */
async function capture(track: MediaStreamTrack): Promise<void> {
  const sink = new Audio();
  sink.muted = true;
  sink.srcObject = new MediaStream([track]);
  await sink.play();
  await audioEngine().capture(track);
}

function candidateInit(candidate: RTCIceCandidate): VoiceMediaEvent {
  return {
    type: 'local-ice',
    candidate: {
      candidate: candidate.candidate,
      sdpMid: candidate.sdpMid,
      sdpMLineIndex: candidate.sdpMLineIndex,
    },
  };
}

async function answer(
  command: Extract<VoiceMediaCommand, { type: 'answer' }>,
): Promise<void> {
  if (peer) return;
  const audio = audioEngine();
  const connection = new RTCPeerConnection({
    iceServers: command.iceServers,
    iceTransportPolicy: command.relayOnly ? 'relay' : 'all',
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
  });
  peer = connection;
  connection.onicecandidate = (event): void => {
    if (event.candidate && event.candidate.candidate)
      report(candidateInit(event.candidate));
  };
  connection.onconnectionstatechange = (): void => {
    const state = connection.connectionState;
    if (
      state === 'connected' ||
      state === 'disconnected' ||
      state === 'failed' ||
      state === 'closed'
    )
      report({ type: 'connection', state });
  };
  connection.ontrack = (event): void => {
    if (event.track.kind !== 'audio') return;
    capture(event.track).catch(() =>
      report({ type: 'failed', stage: 'media' }),
    );
  };
  await connection.setRemoteDescription({
    type: 'offer',
    sdp: command.offerSdp,
  });
  const transceiver = connection
    .getTransceivers()
    .find((each) => each.receiver.track.kind === 'audio');
  const [track] = audio.stream?.getAudioTracks() ?? [];
  if (!transceiver || !track) {
    report({ type: 'failed', stage: 'negotiation' });
    return;
  }
  transceiver.direction = 'sendrecv';
  await transceiver.sender.replaceTrack(track);
  const local = await connection.createAnswer();
  await connection.setLocalDescription(local);
  for (const init of pendingRemoteIce.splice(0))
    await connection.addIceCandidate(init).catch(() => undefined);
  report({ type: 'answer', sdp: local.sdp ?? '' });
  await audio.resume();
}

function handle(command: VoiceMediaCommand): void {
  switch (command.type) {
    case 'answer':
      answer(command).catch(() =>
        report({ type: 'failed', stage: 'negotiation' }),
      );
      return;
    case 'remote-ice':
      for (const candidate of command.candidates) {
        if (peer?.remoteDescription)
          peer.addIceCandidate(candidate).catch(() => undefined);
        else if (pendingRemoteIce.length < 128)
          pendingRemoteIce.push(candidate);
      }
      return;
    case 'flush':
      engine?.flush(command.epoch);
      return;
    case 'listen':
      engine?.setListening(command.on);
      return;
    case 'hold':
      audioEngine().hold();
      return;
    case 'release':
      engine?.release();
      return;
    // Desktop voice mode never reaches the phone's media window.
    case 'local-start':
    case 'local-stop':
      return;
  }
}

ipcRenderer.on(
  VOICE_MEDIA_CHANNELS.command,
  (_event: IpcRendererEvent, command: unknown) => {
    if (isVoiceMediaCommand(command)) handle(command);
  },
);

ipcRenderer.on(VOICE_MEDIA_CHANNELS.ports, (event: IpcRendererEvent) => {
  const [asr, tts] = event.ports;
  if (asr && tts) audioEngine().attachPorts(asr, tts);
});

window.addEventListener('beforeunload', () => {
  peer?.close();
  peer = null;
  void engine?.close();
});
