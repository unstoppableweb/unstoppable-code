export type WorkspaceSourceChangesRefusal =
  | 'not-found'
  | 'not-single-repo'
  | 'no-source-repository'
  | 'invalid-request'
  | 'configuration-unavailable'
  | 'repository-not-local'
  | 'repository-id-conflict';

export class WorkspaceSourceChangesRefusedError extends Error {
  declare readonly cause?: unknown;
  constructor(
    readonly reason: WorkspaceSourceChangesRefusal,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message);
    this.name = 'WorkspaceSourceChangesRefusedError';
    if (options?.cause !== undefined)
      Object.defineProperty(this, 'cause', {
        value: options.cause,
        writable: true,
        configurable: true,
      });
  }
}
