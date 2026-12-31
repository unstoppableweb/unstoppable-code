export interface CloudCredentialReadCache<TRecord> {
  get(backendKey: string): TRecord | null | undefined;
  set(record: TRecord | null, backendKey: string): void;
}

export type CloudCredentialRead<TRecord, TFailure> =
  | {
      readonly status: 'ok';
      readonly record: TRecord | null;
      readonly migrationWriteFailure?: TFailure;
    }
  | {
      readonly status: 'unavailable';
      readonly error: unknown;
      readonly failure: TFailure;
    }
  | {
      readonly status: 'error';
      readonly error: unknown;
      readonly failure?: TFailure;
    };

export interface CloudCredentialQuarantine {
  readonly backupFileName: string;
  move(): Promise<void>;
}

export type CloudCredentialRecovery<TRecord> =
  | { readonly status: 'absent' }
  | { readonly status: 'readable'; readonly record: TRecord }
  | {
      readonly status: 'unreadable';
      prepareQuarantine(): Promise<CloudCredentialQuarantine>;
    };

export interface CloudCredentialPort<TRecord, TFailure, TStorageStatus> {
  read(
    cache?: CloudCredentialReadCache<TRecord>,
  ): Promise<CloudCredentialRead<TRecord, TFailure>>;
  write(record: TRecord): Promise<string>;
  clear(): Promise<void>;
  inspectForRecovery(): Promise<CloudCredentialRecovery<TRecord>>;
  isWritable(): boolean;
  storageStatus(): TStorageStatus;
  assertWritable(): void;
  backendKey(): string;
}
