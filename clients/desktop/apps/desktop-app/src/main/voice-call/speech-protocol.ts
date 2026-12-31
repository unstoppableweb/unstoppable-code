import type { VoiceDeliveryCue } from '@canopy/protocol/canopy-core';
import type { AsrModelFiles, LocalTtsFiles, TtsModelFiles } from './config';

export const ASR_SAMPLE_RATE = 16_000;

export const MAX_DICTATION_FRAME = ASR_SAMPLE_RATE;

export const CLOUD_AUDIO_MIN_SAMPLE_RATE = 8_000;
export const CLOUD_AUDIO_MAX_SAMPLE_RATE = 48_000;
export const MAX_CLOUD_AUDIO_SAMPLES = 48_000 * 120;

export type SpeechWorkerCommand =
  | {
      type: 'init';
      role: 'asr' | 'tts' | 'dictation';
      asr?: AsrModelFiles;
      tts?: TtsModelFiles;
    }
  | { type: 'take'; take: number }
  | { type: 'audio'; take: number; samples: Float32Array }
  | { type: 'finish'; take: number }
  | { type: 'discard'; take: number }
  | { type: 'listen'; on: boolean }
  | {
      type: 'speak';
      id: string;
      text: string;
      epoch: number;
      kokoroReadings?: true;
      cue?: VoiceDeliveryCue;
    }
  | {
      type: 'synthesized';
      id: string;
      epoch: number;
      outcome: 'audio' | 'fallback';
      sampleRate?: number;
      samples?: Float32Array;
    }
  | { type: 'local-voices'; tts: LocalTtsFiles }
  | { type: 'output'; paced?: boolean }
  | { type: 'cancel'; epoch: number };

export type SpeechWorkerEvent =
  | { type: 'ready' }
  | {
      type: 'synthesize';
      id: string;
      epoch: number;
      text: string;
      cue?: VoiceDeliveryCue;
    }
  | { type: 'phrase-audio'; id: string; waitMs: number }
  | { type: 'partial'; text: string }
  | { type: 'final'; text: string }
  | { type: 'transcript'; take: number; text: string; final: boolean }
  | {
      type: 'error';
      code:
        | 'bad_init'
        | 'model_load_failed'
        | 'synthesis_failed'
        | 'transcription_failed';
      epoch?: number;
      take?: number;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const DELIVERY_CUES = {
  warm: true,
  curious: true,
  thoughtful: true,
  amused: true,
  reassuring: true,
} as const satisfies Record<VoiceDeliveryCue, true>;
const DELIVERY_CUE_NAMES: ReadonlySet<unknown> = new Set(
  Object.keys(DELIVERY_CUES),
);

function isDeliveryCue(value: unknown): value is VoiceDeliveryCue {
  return DELIVERY_CUE_NAMES.has(value);
}

const MAX_TEXT = 2_000;
export const MAX_TRANSCRIPT = 100_000;

function isLocalTtsFiles(value: unknown): value is LocalTtsFiles {
  return (
    isRecord(value) &&
    value.kind === 'local' &&
    typeof value.root === 'string' &&
    value.root.length > 0 &&
    typeof value.voice === 'string' &&
    value.voice.length > 0 &&
    (value.speed === undefined ||
      (typeof value.speed === 'number' &&
        Number.isFinite(value.speed) &&
        value.speed > 0))
  );
}

function isSynthesizedAudio(value: Record<string, unknown>): boolean {
  return (
    typeof value.sampleRate === 'number' &&
    Number.isInteger(value.sampleRate) &&
    value.sampleRate >= CLOUD_AUDIO_MIN_SAMPLE_RATE &&
    value.sampleRate <= CLOUD_AUDIO_MAX_SAMPLE_RATE &&
    value.samples instanceof Float32Array &&
    value.samples.length > 0 &&
    value.samples.length <= MAX_CLOUD_AUDIO_SAMPLES
  );
}

function isTake(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function isSpeechWorkerCommand(
  value: unknown,
): value is SpeechWorkerCommand {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case 'init':
      return (
        value.role === 'asr' ||
        value.role === 'tts' ||
        value.role === 'dictation'
      );
    case 'take':
    case 'finish':
    case 'discard':
      return isTake(value.take);
    case 'audio':
      return (
        isTake(value.take) &&
        value.samples instanceof Float32Array &&
        value.samples.length > 0 &&
        value.samples.length <= MAX_DICTATION_FRAME
      );
    case 'listen':
      return typeof value.on === 'boolean';
    case 'speak':
      return (
        typeof value.id === 'string' &&
        typeof value.text === 'string' &&
        value.text.length <= MAX_TEXT &&
        typeof value.epoch === 'number' &&
        (value.kokoroReadings === undefined || value.kokoroReadings === true) &&
        (value.cue === undefined || isDeliveryCue(value.cue))
      );
    case 'synthesized':
      return (
        typeof value.id === 'string' &&
        typeof value.epoch === 'number' &&
        (value.outcome === 'fallback' ||
          (value.outcome === 'audio' && isSynthesizedAudio(value)))
      );
    case 'local-voices':
      return isLocalTtsFiles(value.tts);
    case 'cancel':
      return typeof value.epoch === 'number';
    case 'output':
      return value.paced === undefined || typeof value.paced === 'boolean';
    default:
      return false;
  }
}

export function isSpeechWorkerEvent(
  value: unknown,
): value is SpeechWorkerEvent {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case 'ready':
      return true;
    case 'synthesize':
      return (
        typeof value.id === 'string' &&
        typeof value.epoch === 'number' &&
        typeof value.text === 'string' &&
        value.text.length > 0 &&
        value.text.length <= MAX_TEXT &&
        (value.cue === undefined || isDeliveryCue(value.cue))
      );
    case 'phrase-audio':
      return (
        typeof value.id === 'string' &&
        typeof value.waitMs === 'number' &&
        Number.isFinite(value.waitMs)
      );
    case 'partial':
    case 'final':
      return typeof value.text === 'string' && value.text.length <= MAX_TEXT;
    case 'transcript':
      return (
        isTake(value.take) &&
        typeof value.text === 'string' &&
        value.text.length <= MAX_TRANSCRIPT &&
        typeof value.final === 'boolean'
      );
    case 'error':
      return (
        (value.code === 'bad_init' ||
          value.code === 'model_load_failed' ||
          value.code === 'synthesis_failed' ||
          value.code === 'transcription_failed') &&
        (value.epoch === undefined || typeof value.epoch === 'number') &&
        (value.take === undefined || isTake(value.take))
      );
    default:
      return false;
  }
}
