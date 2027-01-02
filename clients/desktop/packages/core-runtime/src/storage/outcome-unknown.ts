export type StorageOutcomeUnknownStage = 'directory_flush';

export interface PortableStorageOutcomeUnknown {
  readonly name: 'StorageOutcomeUnknownError';
  readonly stage: StorageOutcomeUnknownStage;
  readonly namespaceId?: string;
}

export class StorageOutcomeUnknownError extends Error {
  public readonly stage: StorageOutcomeUnknownStage;
  public readonly namespaceId: string | undefined;
  declare public readonly cause: unknown;

  public constructor(
    stage: StorageOutcomeUnknownStage,
    cause: unknown,
    namespaceId?: string,
  ) {
    super(
      `Storage write outcome unknown: installed, then its ${stage.replace('_', ' ')} failed${
        namespaceId === undefined ? '' : ` (${namespaceId})`
      }`,
    );
    this.name = 'StorageOutcomeUnknownError';
    this.stage = stage;
    this.namespaceId = namespaceId;
    this.cause = cause;
  }

  public toJSON(): PortableStorageOutcomeUnknown {
    return {
      name: 'StorageOutcomeUnknownError',
      stage: this.stage,
      ...(this.namespaceId === undefined
        ? {}
        : { namespaceId: this.namespaceId }),
    };
  }
}

export function isStorageOutcomeUnknownError(
  error: unknown,
): error is StorageOutcomeUnknownError {
  return error instanceof StorageOutcomeUnknownError;
}
