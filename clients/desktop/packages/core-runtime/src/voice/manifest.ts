import type { VoiceChoice, VoiceModel } from '@canopy/protocol/canopy-core';
import { DEFAULT_VOICE_ID } from '@canopy/protocol/preferences';
import type { SpeechModelFile, StoredSpeechModel } from '../dictation/ports';

const file = (
  path: string,
  sizeBytes: number,
  sha256: string,
): SpeechModelFile => ({ path, sizeBytes, sha256 });

export const VOICE_CHOICES: readonly VoiceChoice[] = [
  { id: 'af_heart', label: 'Heart' },
  { id: 'af_bella', label: 'Bella' },
  { id: 'af_nicole', label: 'Nicole' },
  { id: 'af_aoede', label: 'Aoede' },
  { id: 'af_kore', label: 'Kore' },
  { id: 'af_sarah', label: 'Sarah' },
  { id: 'am_michael', label: 'Michael' },
  { id: 'am_fenrir', label: 'Fenrir' },
  { id: 'am_puck', label: 'Puck' },
  { id: 'am_adam', label: 'Adam' },
  { id: 'am_liam', label: 'Liam' },
];

export { DEFAULT_VOICE_ID };

const VOICE_FILES: Readonly<Record<string, SpeechModelFile>> = {
  af_heart: file(
    'kokoro/voices/af_heart.kokorovoice',
    522252,
    '908e14de5b4709da55562129164e618f5d135fcc34dac419e0c3de5189b72d2c',
  ),
  af_bella: file(
    'kokoro/voices/af_bella.kokorovoice',
    522252,
    '2adf09d23249eb9bb9be45e1c9ef65f7f292240e90ad7ec4dc7887481b21e216',
  ),
  af_nicole: file(
    'kokoro/voices/af_nicole.kokorovoice',
    522252,
    '3a1fa3a798870036af991dd5818380f3996dc8ed1478e5bfa0f4ac319bcfceba',
  ),
  af_aoede: file(
    'kokoro/voices/af_aoede.kokorovoice',
    522252,
    'f43fce0480d47b9af884594eaae2bacb12310ec81b4ba98403e7cb3f35a07467',
  ),
  af_kore: file(
    'kokoro/voices/af_kore.kokorovoice',
    522252,
    '9cdd710e0b636b9eac35d394b5f398f53a3f0d604e0b2d25022b6deacf3b9a15',
  ),
  af_sarah: file(
    'kokoro/voices/af_sarah.kokorovoice',
    522252,
    '4f38350f886419ce78eb058040dfba6d06c6fbe73ca0fccf97157b5ab7597cde',
  ),
  am_adam: file(
    'kokoro/voices/am_adam.kokorovoice',
    522252,
    '0031e6b84a18cfb63a16bbf09dec469d3e24494259bd1bc3b87aea318a147a93',
  ),
  am_michael: file(
    'kokoro/voices/am_michael.kokorovoice',
    522252,
    '5656ad6770d9cce2bddf6c0d0446569151555a7d284971fe3cd763f4f74f726f',
  ),
  am_fenrir: file(
    'kokoro/voices/am_fenrir.kokorovoice',
    522252,
    '57e0509083844601a51b5f2d511a6c4b8d73299767621841ff559a0ad8307f96',
  ),
  am_puck: file(
    'kokoro/voices/am_puck.kokorovoice',
    522252,
    'afb24c8b7ca685bd0fe60bc2e10fd3b943165f329fb2c70d61418fb9f043b09f',
  ),
  am_liam: file(
    'kokoro/voices/am_liam.kokorovoice',
    522252,
    'd370afa3729bb29e51ec771aeaeb0403f408089db439c6e5625829259916fa6c',
  ),
};

const ENGINE_FILES: readonly SpeechModelFile[] = [
  file(
    'kokoro/config.json',
    2351,
    '5abb01e2403b072bf03d04fde160443e209d7a0dad49a423be15196b9b43c17f',
  ),
  file(
    'kokoro/prosody.model.ort',
    12376656,
    'e4f83bf18d786ab8c9cd2ad21e326021b9d7d5fe776458755e075c8574ff876a',
  ),
  file(
    'kokoro/prosody.weights.ort',
    16480288,
    '7ead0eed0498a6b8f7abebb7c9bc2867293c5d7cbb71d2bdf442b7ba48ae77e7',
  ),
  file(
    'kokoro/decoder.model.ort',
    39257640,
    '1deaf4c42124a9034e325cf6057ebe58f80f429af68401c573c519a3dd7e56bd',
  ),
  file(
    'kokoro/decoder.weights.ort',
    15299512,
    '80272c16d48026641ee0971252be2a3e24ae0bea75a35ad1a822c124cb3a266e',
  ),
  file(
    'en_us/dict_filtered_heteronyms.tsv',
    2900453,
    '8fb0fa0e3ce1a74b864f03c06ace015257660fa2116c6157d11061f4e35bb6b7',
  ),
  file(
    'en_us/g2p-config.json',
    60,
    'f10e652b28c49edd90a94ceb139b94d2368de5814650d81289fcb985fe1ca0f5',
  ),
  file(
    'en_us/oov/model.ort',
    22143488,
    'ef8d07a0577a07617fabf5282d80d680e4e17ad07a763e7e3748417f94554d94',
  ),
  file(
    'en_us/oov/onnx-config.json',
    4641,
    '60a7cf2592ae66702f56e4368a8614e72235eef89205de96f4cf6bace96c5692',
  ),
];

export type VoiceModelManifestEntry = Omit<VoiceModel, 'voices'> &
  StoredSpeechModel & {
    readonly source: 'synthesis';
    readonly voices: readonly VoiceChoice[];
  };

const files = [
  ...ENGINE_FILES,
  ...VOICE_CHOICES.flatMap(({ id }) => {
    const voice = VOICE_FILES[id];
    return voice ? [voice] : [];
  }),
];

export const KOKORO_EN_US_VOICES: VoiceModelManifestEntry = {
  id: 'kokoro-en-us-26_12_01',
  displayName: 'English voices',
  language: 'en-US',
  license: 'Apache-2.0 AND BSD-2-Clause AND MIT',
  source: 'synthesis',
  voices: VOICE_CHOICES,
  files,
  sizeBytes: files.reduce((total, f) => total + f.sizeBytes, 0),
};

export const DEFAULT_VOICE_MODEL = KOKORO_EN_US_VOICES;

export function isVoiceModelId(id: string): boolean {
  return id.startsWith('kokoro-');
}

export function resolveVoiceId(voice: string | undefined): string {
  return (
    VOICE_CHOICES.find((choice) => choice.id === voice)?.id ?? DEFAULT_VOICE_ID
  );
}
