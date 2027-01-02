import type {
  DictationModel,
  DictationModelFailure,
  SpeechModelProxy,
} from '@canopy/protocol/canopy-core';

export interface SpeechModelFile {
  readonly path: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export type SpeechModelSource = 'recognition' | 'synthesis';

export interface StoredSpeechModel {
  readonly id: string;
  readonly source: SpeechModelSource;
  readonly files: readonly SpeechModelFile[];
  readonly sizeBytes: number;
}

export type SpeechModelManifestEntry = DictationModel &
  StoredSpeechModel & { readonly source: 'recognition' };

export interface SpeechModelInstallProgress {
  readonly phase: 'downloading' | 'verifying';
  readonly receivedBytes: number;
  readonly totalBytes: number;
}

export class SpeechModelInstallError extends Error {
  readonly code: DictationModelFailure['code'];

  constructor(code: DictationModelFailure['code'], message: string) {
    super(message);
    this.name = 'SpeechModelInstallError';
    this.code = code;
  }
}

export interface CoreDictationHost {
  supported(): boolean;
  sourceConfigured(): boolean;
  isInstalled(entry: StoredSpeechModel): Promise<boolean>;
  installedModelIds(): Promise<readonly string[]>;
  storedModelIds(): Promise<readonly string[]>;
  install(
    entry: StoredSpeechModel,
    options: {
      readonly signal: AbortSignal;
      readonly proxies?: readonly SpeechModelProxy[];
      readonly onProgress: (progress: SpeechModelInstallProgress) => void;
    },
  ): Promise<void>;
  remove(modelId: string): Promise<void>;
}
