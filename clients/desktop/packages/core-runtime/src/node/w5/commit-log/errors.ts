export type W5CommitLogErrorCode =
  | 'STORAGE_UNAVAILABLE'
  | 'WRITER_UNAVAILABLE'
  | 'UNSUPPORTED_SCHEMA';

export class W5CommitLogError extends Error {
  constructor(
    readonly code: W5CommitLogErrorCode,
    message: string,
    readonly underlying?: unknown,
  ) {
    super(message);
    this.name = 'W5CommitLogError';
  }
}

export type W5CommitRefusal =
  | 'identity-conflict'
  | 'revision-conflict'
  | 'key-reused'
  | 'outcome-expired'
  | 'in-progress'
  | 'recovery-required'
  | 'unapplied-change'
  | 'unknown-reservation'
  | 'invalid-state'
  | 'create-abandoned';

export class W5CommitRefusedError extends Error {
  constructor(
    readonly reason: W5CommitRefusal,
    message: string,
    readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'W5CommitRefusedError';
  }
}

export class W5ProcessFileLockTimeoutError extends Error {
  constructor(readonly path: string) {
    super(
      "Another process is changing this project's worktree list. Try again in a moment.",
    );
    this.name = 'W5ProcessFileLockTimeoutError';
  }
}

export class W5FileWriteRefusedError extends Error {
  readonly reason = 'fingerprint-conflict';
  constructor(readonly path: string) {
    super('This was changed since it was read. Reload and try again.');
    this.name = 'W5FileWriteRefusedError';
  }
}
