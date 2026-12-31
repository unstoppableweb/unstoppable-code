import type { VoiceIceCandidate } from '@canopy/protocol/remote-control';
import {
  VoiceMicrophoneUnavailableError,
  type VoiceCallPeer,
  type VoiceCallPeerEvents,
} from './voice-call-peer';

const LEVEL_SCALE = 6;

class LevelMeter {
  private readonly source: MediaStreamAudioSourceNode;
  private readonly analyser: AnalyserNode;
  private readonly samples: Float32Array<ArrayBuffer>;

  constructor(context: AudioContext, stream: MediaStream) {
    this.analyser = context.createAnalyser();
    this.analyser.fftSize = 512;
    this.source = context.createMediaStreamSource(stream);
    this.source.connect(this.analyser);
    this.samples = new Float32Array(this.analyser.fftSize);
  }

  level(): number | null {
    this.analyser.getFloatTimeDomainData(this.samples);
    let sum = 0;
    for (const sample of this.samples) sum += sample * sample;
    if (sum === 0) return null;
    return Math.min(1, Math.sqrt(sum / this.samples.length) * LEVEL_SCALE);
  }

  close(): void {
    this.source.disconnect();
  }
}

export function createWebRtcVoicePeer(
  events: VoiceCallPeerEvents,
): VoiceCallPeer {
  let connection: RTCPeerConnection | null = null;
  let microphone: MediaStream | null = null;
  let meter: LevelMeter | null = null;
  let outputMeter: LevelMeter | null = null;
  let audio: AudioContext | null = null;
  let speaker: HTMLAudioElement | null = null;
  let closed = false;

  const audioContext = (): AudioContext => {
    if (audio === null) {
      audio = new AudioContext();
      void audio.resume().catch(() => undefined);
    }
    return audio;
  };

  const receiverLevel = (): number => {
    for (const receiver of connection?.getReceivers() ?? []) {
      if (receiver.track.kind !== 'audio') continue;
      const [source] = receiver.getSynchronizationSources();
      if (source?.audioLevel !== undefined)
        return Math.min(1, source.audioLevel * LEVEL_SCALE);
    }
    return 0;
  };

  let retryPlayback: (() => void) | null = null;
  const stopRetrying = (): void => {
    if (retryPlayback === null) return;
    document.removeEventListener('pointerdown', retryPlayback, true);
    document.removeEventListener('keydown', retryPlayback, true);
    retryPlayback = null;
  };
  const play = (stream: MediaStream): void => {
    if (closed) return;
    const element = (speaker ??= new Audio());
    element.autoplay = true;
    element.srcObject = stream;
    outputMeter?.close();
    outputMeter = new LevelMeter(audioContext(), stream);
    void element.play().catch(() => {
      if (closed || retryPlayback !== null) return;
      const retry = (): void => {
        stopRetrying();
        if (!closed) void element.play().catch(() => undefined);
      };
      retryPlayback = retry;
      document.addEventListener('pointerdown', retry, true);
      document.addEventListener('keydown', retry, true);
    });
  };

  return {
    async offer({ iceServers, relayOnly }): Promise<string> {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });
      } catch (error) {
        throw new VoiceMicrophoneUnavailableError({ cause: error });
      }
      if (closed) {
        for (const track of stream.getTracks()) track.stop();
        throw new VoiceMicrophoneUnavailableError();
      }
      microphone = stream;
      meter = new LevelMeter(audioContext(), stream);
      const peer = new RTCPeerConnection({
        iceServers: iceServers.map((server) => ({
          urls: [...server.urls],
          ...(server.username === undefined
            ? {}
            : { username: server.username }),
          ...(server.credential === undefined
            ? {}
            : { credential: server.credential }),
        })),
        iceTransportPolicy: relayOnly ? 'relay' : 'all',
        bundlePolicy: 'max-bundle',
        rtcpMuxPolicy: 'require',
      });
      connection = peer;
      peer.onicecandidate = (event): void => {
        const candidate = event.candidate;
        if (closed || candidate === null || candidate.candidate === '') return;
        events.onLocalCandidate({
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid,
          sdpMLineIndex: candidate.sdpMLineIndex,
        });
      };
      peer.onconnectionstatechange = (): void => {
        if (!closed) events.onConnectionState(peer.connectionState);
      };
      peer.ontrack = (event): void => {
        const [remote] = event.streams;
        play(remote ?? new MediaStream([event.track]));
      };
      for (const track of stream.getAudioTracks()) peer.addTrack(track, stream);
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      return offer.sdp ?? '';
    },
    async accept(answerSdp): Promise<void> {
      await connection?.setRemoteDescription({
        type: 'answer',
        sdp: answerSdp,
      });
    },
    async addRemoteCandidates(
      candidates: readonly VoiceIceCandidate[],
    ): Promise<void> {
      const peer = connection;
      if (peer === null) return;
      const added = await Promise.allSettled(
        candidates.map((candidate) =>
          peer.addIceCandidate({
            candidate: candidate.candidate,
            sdpMid: candidate.sdpMid ?? null,
            sdpMLineIndex: candidate.sdpMLineIndex ?? null,
          }),
        ),
      );
      const refused = added.find(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected',
      );
      if (refused) throw refused.reason;
    },
    setMicrophoneEnabled(enabled): void {
      for (const track of microphone?.getAudioTracks() ?? [])
        track.enabled = enabled;
    },
    level: (): number => meter?.level() ?? 0,
    outputLevel: (): number => {
      if (outputMeter === null) return 0;
      return outputMeter.level() ?? receiverLevel();
    },
    close(): void {
      if (closed) return;
      closed = true;
      stopRetrying();
      for (const track of microphone?.getTracks() ?? []) track.stop();
      microphone = null;
      meter?.close();
      meter = null;
      outputMeter?.close();
      outputMeter = null;
      void audio?.close().catch(() => undefined);
      audio = null;
      connection?.close();
      connection = null;
      if (speaker) {
        speaker.pause();
        speaker.srcObject = null;
      }
      speaker = null;
    },
  };
}
