import type { AsrModelFiles, TtsModelFiles } from './config';

/** Recognition input: mono Float32 PCM at this rate, in short frames. */
export const ASR_SAMPLE_RATE = 16_000;

/** Longest dictation audio frame the worker accepts, in samples (1 s). */
export const MAX_DICTATION_FRAME = ASR_SAMPLE_RATE;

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
  | { type: 'speak'; id: string; text: string; epoch: number }
  /**
   * Synthesis audio goes to the port this message transfers from now on
   * (read aloud: one port per session, to the window that asked). A paced
   * output synthesizes only a few phrases ahead of what the window says it
   * played (`played` on the port), so nothing queues without bound.
   */
  | { type: 'output'; paced?: boolean }
  /** Drops queued and in-flight synthesis older than `epoch`. */
  | { type: 'cancel'; epoch: number };

/** Speech worker → main. Text only; never audio. */
export type SpeechWorkerEvent =
  | { type: 'ready' }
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

const MAX_TEXT = 2_000;
/** A dictation take can run for minutes; its transcript is longer than a turn. */
export const MAX_TRANSCRIPT = 100_000;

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
        typeof value.epoch === 'number'
      );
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
