export type WorkspaceDeletionRefusal =
  | 'protected'
  | 'configuration-unavailable'
  | 'not-single-repo'
  | 'not-cowork'
  | 'git-cleanup-pending'
  | 'archive-recovery-unverified'
  | 'source-unavailable'
  | 'checkout-shared'
  | 'archive-in-progress'
  | 'repositories-unconfirmed';

export const CONFIGURATION_UNAVAILABLE_REFUSAL =
  'Cannot delete this project while its configuration is unavailable. Reload and try again.';

export class WorkspaceDeletionRefusedError extends Error {
  declare readonly cause?: unknown;

  constructor(
    readonly reason: WorkspaceDeletionRefusal,
    message: string,
    cause?: unknown,
  ) {
    super(message);
    this.name = 'WorkspaceDeletionRefusedError';
    if (cause !== undefined) this.cause = cause;
  }
}
