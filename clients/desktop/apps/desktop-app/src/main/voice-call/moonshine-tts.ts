/**
 * Speech synthesis with Moonshine Voice, for the speech worker. Moonshine runs
 * the Kokoro model, and turns text into phonemes with the full CMU dictionary
 * plus a model for words it does not list, so nothing is skipped or guessed
 * letter by letter. Model files come from `TtsModelFiles.root`, with the
 * dictionary's casual readings of a few words dropped
 * (`pronunciation-dictionary.ts`).
 */
import type { TtsModelFiles } from './config';
import { loadMoonshine, readModelFiles } from './moonshine-runtime';
import { withCarefulReadings } from './pronunciation-dictionary';

const LANGUAGE = 'en_us';

/**
 * Below this a sample is silence: about -50 dBFS, far under any speech
 * sound, far over the engine's silence (about 1e-5).
 */
const SILENCE_LEVEL = 0.003;
/** Silence kept before the first sound, so its onset isn't clipped. */
const LEAD_SECONDS = 0.05;
/** Silence kept after the last sound: the pause before the next phrase. */
const TAIL_SECONDS = 0.25;

/**
 * `samples` with the engine's padding cut to a natural pause. Each phrase
 * comes back with about 0.35 s of silence before it and 0.45 s after, and
 * phrases play back to back, so sentences sat about 0.8 s apart. This keeps
 * {@link LEAD_SECONDS} before and {@link TAIL_SECONDS} after, about 0.3 s
 * between phrases. A clip with no sound passes through unchanged.
 */
export function trimSilence(
  samples: Float32Array,
  sampleRate: number,
): Float32Array {
  let first = 0;
  while (
    first < samples.length &&
    Math.abs(samples[first] ?? 0) < SILENCE_LEVEL
  )
    first += 1;
  if (first === samples.length) return samples;
  let last = samples.length - 1;
  while (last > first && Math.abs(samples[last] ?? 0) < SILENCE_LEVEL)
    last -= 1;
  const start = Math.max(0, first - Math.round(LEAD_SECONDS * sampleRate));
  const end = Math.min(
    samples.length,
    last + 1 + Math.round(TAIL_SECONDS * sampleRate),
  );
  return start === 0 && end === samples.length
    ? samples
    : // A copy, so only the trimmed audio crosses the port.
      samples.slice(start, end);
}

export interface Synthesizer {
  /** Mono float PCM for `text`, blocking the worker while it computes. */
  synthesize(text: string): { samples: Float32Array; sampleRate: number };
  close(): void;
}

export async function loadMoonshineSynthesizer(
  files: TtsModelFiles,
): Promise<Synthesizer> {
  const { loadMoonshineModule, TextToSpeech } = loadMoonshine();
  const module = await loadMoonshineModule();
  const voice = `kokoro_${files.voice}`;
  if (!module.ttsDependencies)
    throw new Error('This Moonshine build has no synthesis');
  const assets = withCarefulReadings(
    await readModelFiles(files.root, module.ttsDependencies(LANGUAGE, voice)),
  );
  const tts = new TextToSpeech()
    .language(LANGUAGE)
    .voice(voice)
    .useModule(module)
    .assets(assets);
  // Kokoro's own pace option; the engine refuses anything but a positive
  // finite number.
  if (files.speed !== undefined && files.speed !== 1)
    tts.nativeOptions({ speed: String(files.speed) });
  await tts.load();
  return {
    synthesize(text) {
      const result = tts.synthesize(text);
      return {
        samples: trimSilence(result.audio, result.sampleRate),
        sampleRate: result.sampleRate,
      };
    },
    close() {
      tts.close();
    },
  };
}
