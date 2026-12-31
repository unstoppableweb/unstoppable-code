import type { VoiceDeliveryCue } from '@canopy/protocol/canopy-core';
import type { AsrModelFiles, LocalTtsFiles, TtsModelFiles } from './config';

/** Recognition input: mono Float32 PCM at this rate, in short frames. */
export const ASR_SAMPLE_RATE = 16_000;

/** Longest dictation audio frame the worker accepts, in samples (1 s). */
export const MAX_DICTATION_FRAME = ASR_SAMPLE_RATE;

/** The sample rates a cloud phrase's audio may have. */
export const CLOUD_AUDIO_MIN_SAMPLE_RATE = 8_000;
export const CLOUD_AUDIO_MAX_SAMPLE_RATE = 48_000;
/** The most samples one cloud phrase carries: two minutes at 48 kHz. */
export const MAX_CLOUD_AUDIO_SAMPLES = 48_000 * 120;

/** Main → speech worker (`process.parentPort`). */
export type SpeechWorkerCommand =
  | {
      type: 'init';
      /**
       * `asr`: a voice call's recognition, its audio on the port `init`
       * transfers. `tts`: synthesis. `dictation`: the composer's dictation
       * (macOS), one take at a time, its audio in `audio` commands so it
       * stays in order with `take`, `finish` and `discard`.
       */
      role: 'asr' | 'tts' | 'dictation';
      asr?: AsrModelFiles;
      tts?: TtsModelFiles;
    }
  /** Dictation: a new take starts; anything left of an earlier one is dropped. */
  | { type: 'take'; take: number }
  /** Dictation: one frame of the take's 16 kHz mono audio. */
  | { type: 'audio'; take: number; samples: Float32Array }
  /** Dictation: the take's audio ended; answer with its final transcript. */
  | { type: 'finish'; take: number }
  /** Dictation: throw the take away, with no transcript. */
  | { type: 'discard'; take: number }
  /** Recognition on or off (mute); either way the stream restarts. */
  | { type: 'listen'; on: boolean }
  | {
      type: 'speak';
      id: string;
      text: string;
      epoch: number;
      /**
       * Apply the local voice's readings of symbols (`kokoro-readings.ts`)
       * when this phrase is spoken with the local voice. Voice calls and
       * voice mode set it; read aloud never did. The cloud voice never gets
       * them.
       */
      kokoroReadings?: true;
      /**
       * How the phrase opens, for the cloud voice only: main renders it as
       * the model's markup on the request. The local voice speaks `text`.
       */
      cue?: VoiceDeliveryCue;
    }
  /**
   * Cloud synthesis: main's answer to `synthesize`. `audio` carries the
   * phrase's mono PCM; `fallback` switches the session to the local voice,
   * which then speaks every phrase whose audio has not been posted.
   */
  | {
      type: 'synthesized';
      id: string;
      epoch: number;
      outcome: 'audio' | 'fallback';
      sampleRate?: number;
      samples?: Float32Array;
    }
  /**
   * Cloud synthesis: the local voice's files, once read aloud downloaded
   * them after a fallback (the session started without them).
   */
  | { type: 'local-voices'; tts: LocalTtsFiles }
  /**
   * Synthesis audio goes to the port this message transfers from now on
   * (read aloud: one port per session, to the window that asked). A paced
   * output synthesizes only a few phrases ahead of what the window says it
   * played (`played` on the port), so nothing queues without bound.
   */
  | { type: 'output'; paced?: boolean }
  /** Drops queued and in-flight synthesis older than `epoch`. */
  | { type: 'cancel'; epoch: number };

/**
 * Speech worker → main. Text only; never audio. Cloud audio goes the other
 * way: main fetches it from the web core and passes it to the worker in
 * `synthesized`, which posts it to the session's output port.
 */
export type SpeechWorkerEvent =
  | { type: 'ready' }
  /** Cloud synthesis: one phrase for main to synthesize with the cloud voice. */
  | {
      type: 'synthesize';
      id: string;
      epoch: number;
      text: string;
      cue?: VoiceDeliveryCue;
    }
  /**
   * A phrase's audio went to the output: `waitMs` after `speak` asked for
   * it, queued behind earlier phrases and synthesized.
   */
  | { type: 'phrase-audio'; id: string; waitMs: number }
  | { type: 'partial'; text: string }
  | { type: 'final'; text: string }
  /**
   * Dictation: the take's words so far (`final`: false), or all of them once
   * its audio ended (`final`: true), after which the take is over.
   */
  | { type: 'transcript'; take: number; text: string; final: boolean }
  | {
      type: 'error';
      code:
        | 'bad_init'
        | 'model_load_failed'
        | 'synthesis_failed'
        | 'transcription_failed';
      /** The epoch of the phrase that failed to synthesize. */
      epoch?: number;
      /** The dictation take that failed. */
      take?: number;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * The protocol's delivery cues, listed here so the speech worker's bundle
 * doesn't load the protocol's schemas; `satisfies` keeps the two equal.
 */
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
/** A dictation take can run for minutes; its transcript is longer than a turn. */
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
