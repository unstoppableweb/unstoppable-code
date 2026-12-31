/**
 * Speech synthesis with Moonshine Voice, for the speech worker. Moonshine runs
 * the Kokoro model, and turns text into phonemes with the full CMU dictionary
 * plus a model for words it does not list, so nothing is skipped or guessed
 * letter by letter. Model files come from `LocalTtsFiles.root`, with the
 * dictionary's casual readings of a few words dropped
 * (`pronunciation-dictionary.ts`).
 */
import type { LocalTtsFiles } from './config';
import { loadMoonshine, readModelFiles } from './moonshine-runtime';
import { withCarefulReadings } from './pronunciation-dictionary';
import { trimSilence } from './trim-silence';

const LANGUAGE = 'en_us';

export interface Synthesizer {
  /** Mono float PCM for `text`, blocking the worker while it computes. */
  synthesize(text: string): { samples: Float32Array; sampleRate: number };
  close(): void;
}

export async function loadMoonshineSynthesizer(
  files: LocalTtsFiles,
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
