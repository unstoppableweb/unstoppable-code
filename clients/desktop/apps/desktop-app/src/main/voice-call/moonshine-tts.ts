import type { LocalTtsFiles } from './config';
import {
  loadMoonshine,
  readModelFiles,
} from '@canopy/execution-engine/node/speech-engine/moonshine-runtime';
import { withCarefulReadings } from './pronunciation-dictionary';
import { trimSilence } from './trim-silence';

const LANGUAGE = 'en_us';

export interface Synthesizer {
  synthesize(text: string): { samples: Float32Array; sampleRate: number };
}

export async function loadMoonshineSynthesizer(
  files: LocalTtsFiles,
): Promise<Synthesizer> {
  const { loadMoonshineModule, TextToSpeech } = await loadMoonshine();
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
  };
}
