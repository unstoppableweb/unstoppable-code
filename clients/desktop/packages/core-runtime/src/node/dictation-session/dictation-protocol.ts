import { ASR_SAMPLE_RATE, type AsrModelFiles } from './files';

export const MAX_DICTATION_FRAME = ASR_SAMPLE_RATE;
export const MAX_TRANSCRIPT = 100_000;

export type DictationWorkerCommand =
  | { type: 'init'; asr: AsrModelFiles }
  | { type: 'take'; take: number }
  | { type: 'audio'; take: number; samples: Float32Array }
  | { type: 'finish'; take: number }
  | { type: 'discard'; take: number };

export type DictationWorkerEvent =
  | { type: 'ready' }
  | { type: 'transcript'; take: number; text: string; final: boolean }
  | {
      type: 'error';
      code: 'bad_init' | 'model_load_failed' | 'transcription_failed';
      take?: number;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isTake(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isAsrModelFiles(value: unknown): value is AsrModelFiles {
  return (
    isRecord(value) &&
    typeof value.root === 'string' &&
    value.root.length > 0 &&
    (value.model === 'tiny' ||
      value.model === 'small' ||
      value.model === 'medium')
  );
}

export function isDictationWorkerCommand(
  value: unknown,
): value is DictationWorkerCommand {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case 'init':
      return isAsrModelFiles(value.asr);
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
    default:
      return false;
  }
}

export function isDictationWorkerEvent(
  value: unknown,
): value is DictationWorkerEvent {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case 'ready':
      return true;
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
          value.code === 'transcription_failed') &&
        (value.take === undefined || isTake(value.take))
      );
    default:
      return false;
  }
}
