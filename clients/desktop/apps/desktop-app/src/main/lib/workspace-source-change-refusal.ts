export type WorkspaceSourceChangesRefusal =
  | 'not-found'
  | 'not-single-repo'
  | 'no-source-repository'
  | 'invalid-request'
  | 'configuration-unavailable'
  | 'repository-not-local'
  | 'repository-id-conflict';

/**
 * `core.workspace.sourceChanges.apply` was refused (CAN-3819). Only a refusal
 * before effects releases a retry key; rollback does not prove safe retry.
 */
export class WorkspaceSourceChangesRefusedError extends Error {
  // `declare`: only some programs' libs (via type-fest) give Error a `cause`.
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
