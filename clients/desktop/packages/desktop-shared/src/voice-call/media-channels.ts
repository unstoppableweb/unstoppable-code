import type {
  VoiceIceCandidate,
  VoiceIceServer,
} from '@canopy/protocol/remote-control';

export const VOICE_MEDIA_CHANNELS = {
  command: 'voice-call-media:command',
  ports: 'voice-call-media:ports',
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
  | { type: 'flush'; epoch: number }
  | { type: 'listen'; on: boolean }
  | { type: 'hold' }
  | { type: 'release' }
  | { type: 'local-start' }
  | { type: 'local-stop' };

export type VoiceMediaEvent =
  | { type: 'answer'; sdp: string }
  | { type: 'local-ice'; candidate: VoiceIceCandidate }
  | {
      type: 'connection';
      state: 'connected' | 'disconnected' | 'failed' | 'closed';
    }
  | { type: 'utterance-done'; id: string }
  | { type: 'held'; id: string }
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

export type VoiceSpeechAudio =
  | {
      type: 'audio';
      id: string;
      epoch: number;
      sampleRate: number;
      samples: Float32Array;
    }
  | { type: 'end'; id: string; epoch: number };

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
