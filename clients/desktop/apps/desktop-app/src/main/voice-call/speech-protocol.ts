import type { AsrModelFiles, TtsModelFiles } from './config';

/** Recognition input: mono Float32 PCM at this rate, in short frames. */
export const ASR_SAMPLE_RATE = 16_000;

/** Main → speech worker (`process.parentPort`). */
export type SpeechWorkerCommand =
  | {
      type: 'init';
      role: 'asr' | 'tts';
      asr?: AsrModelFiles;
      tts?: TtsModelFiles;
    }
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
  | {
      type: 'error';
      code: 'bad_init' | 'model_load_failed' | 'synthesis_failed';
      /** The epoch of the phrase that failed to synthesize. */
      epoch?: number;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const MAX_TEXT = 2_000;

export function isSpeechWorkerCommand(
  value: unknown,
): value is SpeechWorkerCommand {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case 'init':
      return value.role === 'asr' || value.role === 'tts';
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
    case 'error':
      return (
        (value.code === 'bad_init' ||
          value.code === 'model_load_failed' ||
          value.code === 'synthesis_failed') &&
        (value.epoch === undefined || typeof value.epoch === 'number')
      );
    default:
      return false;
  }
}
