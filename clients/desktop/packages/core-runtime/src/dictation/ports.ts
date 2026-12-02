import type {
  DictationModel,
  DictationModelFailure,
} from '@canopy/protocol/canopy-core';

/** One file of a model, as the manifest pins it. */
export interface SpeechModelFile {
  /**
   * Path under the download location for the model's source, such as
   * `medium-streaming-en/quantized_26_11_02/encoder.ort` (recognition) or
   * `kokoro/voices/af_heart.kokorovoice` (synthesis).
   */
  readonly path: string;
  readonly sizeBytes: number;
  /** Lowercase hex sha256. */
  readonly sha256: string;
}

/**
 * Where a model's files come from, and how they lay out once installed.
 * `recognition`: Moonshine's `model/` tree; each file installs under its
 * own name, as the Linux dictation helper reads it. `synthesis`: Moonshine's
 * `tts/` tree; each file keeps its path (`kokoro/…`, `en_us/…`), as the
 * speech engine reads it.
 */
export type SpeechModelSource = 'recognition' | 'synthesis';

/** What the host stores for one model version: its id and pinned files. */
export interface StoredSpeechModel {
  readonly id: string;
  readonly source: SpeechModelSource;
  readonly files: readonly SpeechModelFile[];
  /** The sum of every file's size. */
  readonly sizeBytes: number;
}

/** A recognition model the app version can use, with every file it downloads. */
export type SpeechModelManifestEntry = DictationModel &
  StoredSpeechModel & { readonly source: 'recognition' };

/** Progress of one install, in bytes of the whole model. */
export interface SpeechModelInstallProgress {
  readonly phase: 'downloading' | 'verifying';
  readonly receivedBytes: number;
  readonly totalBytes: number;
}

/** A host failure with the status code core reports. */
export class SpeechModelInstallError extends Error {
  readonly code: DictationModelFailure['code'];

  constructor(code: DictationModelFailure['code'], message: string) {
    super(message);
    this.name = 'SpeechModelInstallError';
    this.code = code;
  }
}

/**
 * What `core.dictation.*` and `core.voice.*` need from the host that stores
 * speech models. The host owns the files: where they live, fetching through
 * the user's network settings, checking each file's sha256 and moving a
 * verified copy into place. Core owns which model this version uses, when
 * to fetch it, and which copies to remove. Recognition and synthesis models
 * share one store, so voice features and Linux dictation share one copy of
 * the recognition model.
 */
export interface CoreDictationHost {
  /** Whether this host has a feature that needs the model now. */
  supported(): boolean;
  /** Whether this build has a download location for models. */
  sourceConfigured(): boolean;
  /** Whether a verified copy of exactly this manifest entry is installed. */
  isInstalled(entry: StoredSpeechModel): Promise<boolean>;
  /** The ids of every model installed with a verified marker, of any version. */
  installedModelIds(): Promise<readonly string[]>;
  /** The ids of every model with files on disk: installed, stale or partial. */
  storedModelIds(): Promise<readonly string[]>;
  /**
   * Downloads, verifies and installs `entry`. Resumes files a previous
   * attempt left partly downloaded. Nothing reaches the installed location
   * until every file matched its sha256. Rejects with a
   * `SpeechModelInstallError`, or an `AbortError` when `signal` aborts; an
   * aborted install keeps its partial files for the next one to resume.
   */
  install(
    entry: StoredSpeechModel,
    options: {
      readonly signal: AbortSignal;
      readonly onProgress: (progress: SpeechModelInstallProgress) => void;
    },
  ): Promise<void>;
  /** Deletes a model's files, installed or partial. */
  remove(modelId: string): Promise<void>;
}
