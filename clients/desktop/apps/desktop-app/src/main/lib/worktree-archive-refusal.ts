export type WorktreeArchiveRefusal =
  | 'unsupported-workspace'
  | 'kind-mismatch'
  | 'not-found'
  | 'busy'
  | 'source-unavailable'
  | 'checkout-shared'
  | 'restore-finish-pending'
  | 'payload-not-saved'
  | 'chats-not-saved'
  | 'archive-restored';

export class WorktreeArchiveRefusedError extends Error {
  constructor(
    readonly reason: WorktreeArchiveRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'WorktreeArchiveRefusedError';
  }
}
