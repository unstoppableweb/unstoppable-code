export interface AntigravityRuntimeStatus {
  supported: boolean;
  installed: boolean;
  managed: boolean;
  version: string;
  executable?: string;
  phase: 'idle' | 'downloading' | 'verifying' | 'installed' | 'failed';
  error?: string;
  detached?: true;
}

export interface AntigravityRuntimeApi {
  status(): Promise<AntigravityRuntimeStatus>;
  hostSupported(): Promise<boolean>;
  install(operationId: string): Promise<AntigravityRuntimeStatus>;
  cancel(operationId: string): Promise<void>;
  onProgress(callback: (status: AntigravityRuntimeStatus) => void): () => void;
}
