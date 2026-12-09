import type { SpeechModelFile, SpeechModelManifestEntry } from './ports';

/*
 * The speech models this app version can use, pinned by size and sha256 (D5
 * of the Linux dictation plan). A new model version is a new id, so it
 * installs into its own directory beside the old one.
 *
 * File paths follow Moonshine's own layout (`<model>/<version>/<file>`) under
 * the download location, so a mirror that copies that layout serves them.
 * The release step that mirrors these files to Canopy-controlled storage
 * checks them against Moonshine's CRC-32C manifest once; the app checks
 * only these sha256 values.
 */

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

const MEDIUM = 'medium-streaming-en/quantized_26_11_02';
const VOICE_MODE_MEDIUM = 'medium-streaming-en/quantized_26_07_30';
const SMALL = 'small-streaming-en/quantized_26_11_02';

export const MOONSHINE_MEDIUM_STREAMING_EN = entry({
  id: 'moonshine-medium-streaming-en-quantized_26_11_02',
  displayName: 'English (medium)',
  architecture: 'medium-streaming',
  language: 'en',
  license: 'MIT',
  files: [
    file(
      MEDIUM,
      'adapter.ort',
      3651256,
      'cbc25da09b781d3c7e4519fe7e7869d47caa6659e73b7d6f3dcc00613a5947af',
    ),
    file(
      MEDIUM,
      'cross_kv.ort',
      11643720,
      '5a93856515ee2ba577ab968f1238a55b84e6d4cc55b005f7d82d618d7b2db0fc',
    ),
    file(
      MEDIUM,
      'decoder_kv.ort',
      147137432,
      '83916c35fe11999ab1034cbc840602268b4f054282d4d7e0376ff2e55dcd4810',
    ),
    file(
      MEDIUM,
      'encoder.ort',
      94705336,
      '29ceb7c83876b44a2c47200f5f864c602e4a91d80fd8a09b17246b5b64f2341d',
    ),
    file(
      MEDIUM,
      'frontend.model.ort',
      28768,
      '70d3b8de94e3b8e3b81b0fbb019e32a67d3eb40a174292e0db2e3536bdd833ba',
    ),
    file(
      MEDIUM,
      'frontend.weights.ort',
      11889512,
      '627934b415c8db6f275a14e59ff419436b27279e00bbc8ea30a274973dfc6dec',
    ),
    file(
      MEDIUM,
      'streaming_config.json',
      513,
      '28e83b7a28e91472692a035e0dae3116422ae43aeb2bef5ed822c44ce89b88af',
    ),
    file(
      MEDIUM,
      'tokenizer.bin',
      249974,
      '6884b35fd6377d4c4d32336a0bc152f36b64d1e45b6503683cdc238250a8472d',
    ),
  ],
});

export const MOONSHINE_SMALL_STREAMING_EN = entry({
  id: 'moonshine-small-streaming-en-quantized_26_11_02',
  displayName: 'English (small)',
  architecture: 'small-streaming',
  language: 'en',
  license: 'MIT',
  files: [
    file(
      SMALL,
      'adapter.ort',
      2870320,
      '100d4806a3ba19b739fa9ae5c952e4d5267983090eea4a085e08d3e0bfd6875b',
    ),
    file(
      SMALL,
      'cross_kv.ort',
      5356496,
      'aa0ed033b7065ef744c36dce00228c708b43f2f2410e8ec782a960105c8595f7',
    ),
    file(
      SMALL,
      'decoder_kv.ort',
      82043616,
      'e4fae3869851b861177b5e1619c77ec9262365b2747ec322298d11753e88b38d',
    ),
    file(
      SMALL,
      'encoder.ort',
      44148536,
      'f61486dc7b017cee99196366dcc977a173f45f2f387b0b7977695d0f0565d234',
    ),
    file(
      SMALL,
      'frontend.model.ort',
      26992,
      '4a8d5ef7e99a5e3011dbf09ffac4176056587f2aec20f885d606b9f55fbed408',
    ),
    file(
      SMALL,
      'frontend.weights.ort',
      7769416,
      '5379f3dfebe849c6cbacf84f0aa7441956f9572efe1720d44aa267e7dff93056',
    ),
    file(
      SMALL,
      'streaming_config.json',
      512,
      '26f02b6afb22d60871a5efd85c3d38e569cc0ddb6c5eb6e93d3260152ae8a47a',
    ),
    file(
      SMALL,
      'tokenizer.bin',
      249974,
      '6884b35fd6377d4c4d32336a0bc152f36b64d1e45b6503683cdc238250a8472d',
    ),
  ],
});

/**
 * The recognition model voice mode's speech engine reads (CAN-8468). The
 * engine (`@moonshine-ai/moonshine-wasm` 0.1.6, its newest release) loads
 * one `frontend.ort`, which `quantized_26_11_02` splits into a model and its
 * weights, so every desktop pins the version before the split. Sizes and
 * sha256 were taken from Moonshine's own server over HTTPS, without
 * redirects, on 2026-12-01.
 */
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

/** Verified pre-migration copies the Linux helper can still read. */
export const LEGACY_LINUX_DICTATION_MODELS: readonly SpeechModelManifestEntry[] =
  [MOONSHINE_MEDIUM_STREAMING_EN, MOONSHINE_SMALL_STREAMING_EN];

/** Every model this version knows, by id. */
export const SPEECH_MODEL_MANIFEST: Readonly<
  Record<string, SpeechModelManifestEntry>
> = {
  [MOONSHINE_MEDIUM_STREAMING_EN.id]: MOONSHINE_MEDIUM_STREAMING_EN,
  [MOONSHINE_SMALL_STREAMING_EN.id]: MOONSHINE_SMALL_STREAMING_EN,
  [MOONSHINE_MEDIUM_STREAMING_EN_VOICE_MODE.id]:
    MOONSHINE_MEDIUM_STREAMING_EN_VOICE_MODE,
};

/**
 * One recognition model for dictation and voice mode on every desktop.
 * The legacy Linux copies stay known until the replacement verifies, so
 * existing users can dictate through the helper during migration (CAN-8627).
 */
export const DEFAULT_SPEECH_MODEL = MOONSHINE_MEDIUM_STREAMING_EN_VOICE_MODE;
