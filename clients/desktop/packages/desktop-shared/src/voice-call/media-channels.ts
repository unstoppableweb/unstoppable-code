import type {
  VoiceIceCandidate,
  VoiceIceServer,
} from '@canopy/protocol/remote-control';

/**
 * Private channels between main and a voice call's hidden media window,
 * which holds the call's peer connection. Never exposed to app renderers,
 * and never tunneled.
 */
export const VOICE_MEDIA_CHANNELS = {
  /** Main → media window. */
  command: 'voice-call-media:command',
  /** Main → media window, once: the recognition and synthesis ports. */
  ports: 'voice-call-media:ports',
  /** Media window → main. */
  event: 'voice-call-media:event',
} as const;

export type VoiceMediaCommand =
  | {
      type: 'answer';
      offerSdp: string;
      iceServers: VoiceIceServer[];
      relayOnly: boolean;
    }
  | { type: 'remote-ice'; candidates: VoiceIceCandidate[] }
  /** Drops queued and playing speech older than `epoch`. */
  | { type: 'flush'; epoch: number }
  /** Stops sending the microphone's audio to recognition (mute). */
  | { type: 'listen'; on: boolean }
  /**
   * Holds speech that arrives from now on instead of playing it, reporting
   * `held` as each phrase is complete, until `release` plays it all in
   * order. A phone's greeting waits here until the phone answers.
   */
  | { type: 'hold' }
  | { type: 'release' }
  /**
   * Desktop voice mode: open this computer's microphone (echo cancellation
   * on) and play speech on its speakers, with no peer connection.
   */
  | { type: 'local-start' }
  /** Desktop voice mode: stop playback and release the microphone now. */
  | { type: 'local-stop' };

export type VoiceMediaEvent =
  | { type: 'answer'; sdp: string }
  | { type: 'local-ice'; candidate: VoiceIceCandidate }
  | {
      type: 'connection';
      state: 'connected' | 'disconnected' | 'failed' | 'closed';
    }
  | { type: 'utterance-done'; id: string }
  /** A held phrase's audio is all here, ready to play on `release`. */
  | { type: 'held'; id: string }
  /** Desktop voice mode: the microphone is open and speech can play. */
  | { type: 'local-started' }
  | { type: 'failed'; stage: 'negotiation' | 'media' | 'microphone' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const MAX_SDP = 16 * 1024;
const MAX_CANDIDATE = 1024;

function isCandidate(value: unknown): value is VoiceIceCandidate {
  return (
    isRecord(value) &&
    typeof value.candidate === 'string' &&
    value.candidate.length <= MAX_CANDIDATE &&
    (value.sdpMid === undefined ||
      value.sdpMid === null ||
      (typeof value.sdpMid === 'string' && value.sdpMid.length <= 32)) &&
    (value.sdpMLineIndex === undefined ||
      value.sdpMLineIndex === null ||
      (typeof value.sdpMLineIndex === 'number' &&
        Number.isInteger(value.sdpMLineIndex) &&
        value.sdpMLineIndex >= 0 &&
        value.sdpMLineIndex <= 16))
  );
}

export function isVoiceMediaEvent(value: unknown): value is VoiceMediaEvent {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case 'answer':
      return (
        typeof value.sdp === 'string' &&
        value.sdp.length <= MAX_SDP &&
        value.sdp.startsWith('v=0')
      );
    case 'local-ice':
      return isCandidate(value.candidate);
    case 'connection':
      return (
        value.state === 'connected' ||
        value.state === 'disconnected' ||
        value.state === 'failed' ||
        value.state === 'closed'
      );
    case 'utterance-done':
    case 'held':
      return typeof value.id === 'string' && value.id.length <= 128;
    case 'local-started':
      return true;
    case 'failed':
      return (
        value.stage === 'negotiation' ||
        value.stage === 'media' ||
        value.stage === 'microphone'
      );
    default:
      return false;
  }
}

export function isVoiceMediaCommand(
  value: unknown,
): value is VoiceMediaCommand {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case 'answer':
      return (
        typeof value.offerSdp === 'string' &&
        Array.isArray(value.iceServers) &&
        typeof value.relayOnly === 'boolean'
      );
    case 'remote-ice':
      return (
        Array.isArray(value.candidates) && value.candidates.every(isCandidate)
      );
    case 'flush':
      return typeof value.epoch === 'number';
    case 'listen':
      return typeof value.on === 'boolean';
    case 'hold':
    case 'release':
    case 'local-start':
    case 'local-stop':
      return true;
    default:
      return false;
  }
}

/** Synthesized speech on the audio port (speech worker → media window). */
export type VoiceSpeechAudio =
  | {
      type: 'audio';
      id: string;
      epoch: number;
      sampleRate: number;
      samples: Float32Array;
    }
  | { type: 'end'; id: string; epoch: number };

/**
 * Window → synthesis worker on a paced output (read aloud, CAN-8467): the
 * phrase `id` finished playing, so the worker may synthesize another.
 */
export interface VoiceSpeechPlayed {
  readonly type: 'played';
  readonly id: string;
}

export function isVoiceSpeechPlayed(
  value: unknown,
): value is VoiceSpeechPlayed {
  return (
    isRecord(value) && value.type === 'played' && typeof value.id === 'string'
  );
}

export function isVoiceSpeechAudio(value: unknown): value is VoiceSpeechAudio {
  if (!isRecord(value)) return false;
  if (typeof value.id !== 'string' || typeof value.epoch !== 'number')
    return false;
  if (value.type === 'end') return true;
  return (
    value.type === 'audio' &&
    typeof value.sampleRate === 'number' &&
    value.sampleRate >= 8_000 &&
    value.sampleRate <= 48_000 &&
    value.samples instanceof Float32Array
  );
}
