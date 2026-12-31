import type { SpeechModelFile, SpeechModelManifestEntry } from './ports';

const file = (
  directory: string,
  name: string,
  sizeBytes: number,
  sha256: string,
): SpeechModelFile => ({ path: `${directory}/${name}`, sizeBytes, sha256 });

function entry(
  model: Omit<SpeechModelManifestEntry, 'sizeBytes' | 'source'>,
): SpeechModelManifestEntry {
  return {
    ...model,
    source: 'recognition',
    sizeBytes: model.files.reduce((total, f) => total + f.sizeBytes, 0),
  };
}

const VOICE_MODE_MEDIUM = 'medium-streaming-en/quantized_26_07_30';

export const MOONSHINE_MEDIUM_STREAMING_EN_VOICE_MODE = entry({
  id: 'moonshine-medium-streaming-en-quantized_26_07_30',
  displayName: 'English (medium)',
  architecture: 'medium-streaming',
  language: 'en',
  license: 'MIT',
  files: [
    file(
      VOICE_MODE_MEDIUM,
      'adapter.ort',
      3651296,
      '3f2a287def57cc094367a0eec3c4f5fc36a32ec420e86764b696920991b20281',
    ),
    file(
      VOICE_MODE_MEDIUM,
      'cross_kv.ort',
      11643776,
      '642f6e21cd305be79342207c6f9e6b681d469d55bc48c72b27b84846fb71fd1e',
    ),
    file(
      VOICE_MODE_MEDIUM,
      'decoder_kv.ort',
      146972408,
      '193bb366492b74fc4ad338c6778e8d8eb916aaa11b5aa264f9057f4db7759486',
    ),
    file(
      VOICE_MODE_MEDIUM,
      'encoder.ort',
      94705376,
      '12915e76ebac7dd287c5ea63965d06103a53ba1ce242a4a34f318f3958c60c37',
    ),
    file(
      VOICE_MODE_MEDIUM,
      'frontend.ort',
      47467576,
      '100a4cbc1e96f4f5586330ff60d5f6240813dbb399a0b9c6a187a9491ab716cc',
    ),
    file(
      VOICE_MODE_MEDIUM,
      'streaming_config.json',
      513,
      '28e83b7a28e91472692a035e0dae3116422ae43aeb2bef5ed822c44ce89b88af',
    ),
    file(
      VOICE_MODE_MEDIUM,
      'tokenizer.bin',
      249974,
      '6884b35fd6377d4c4d32336a0bc152f36b64d1e45b6503683cdc238250a8472d',
    ),
  ],
});

export const DEFAULT_SPEECH_MODEL = MOONSHINE_MEDIUM_STREAMING_EN_VOICE_MODE;

export const RETIRED_SPEECH_MODEL_IDS: readonly string[] = Object.freeze([
  'moonshine-medium-streaming-en-quantized_26_11_02',
  'moonshine-small-streaming-en-quantized_26_11_02',
]);
