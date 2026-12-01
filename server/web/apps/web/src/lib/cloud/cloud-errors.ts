/** Missing or foreign-owned cloud resource. */
export class CloudNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudNotFoundError';
  }
}
/** A lifecycle transition lost a race or requires restoring the parent first. */
export class CloudLifecycleConflictError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'CloudLifecycleConflictError';
  }
}

/** A turn bound to one Core session was about to go to another, so it was not sent. */
export class CloudChatSessionChangedError extends Error {
  constructor(chatId: string) {
    super(
      `cloud chat ${chatId} moved to another Core session before its turn was sent`,
    );
    this.name = 'CloudChatSessionChangedError';
  }
}

/**
 * Why a project default plugins write was refused (REG-3015). Both leave the
 * defaults and their revision untouched, and both clear on a reread and retry.
 */
export const WORKSPACE_DEFAULTS_CONFLICT_CODES = {
  /** The stored revision is not the one the caller read. */
  changed: 'workspace_defaults_changed',
  /** A chat kept changing while the write pinned its current selection. */
  chatsBusy: 'workspace_defaults_chats_busy',
} as const;

export type WorkspaceDefaultsConflictCode =
  (typeof WORKSPACE_DEFAULTS_CONFLICT_CODES)[keyof typeof WORKSPACE_DEFAULTS_CONFLICT_CODES];

const WORKSPACE_DEFAULTS_CONFLICT_MESSAGES: Record<
  WorkspaceDefaultsConflictCode,
  string
> = {
  workspace_defaults_changed:
    "This project's default plugins changed. Reload and try again.",
  workspace_defaults_chats_busy:
    "Couldn't change this project's default plugins because some of its chats couldn't be updated first. Try again.",
};

export class CloudWorkspaceDefaultsConflictError extends Error {
  readonly status = 409;
  constructor(readonly code: WorkspaceDefaultsConflictCode) {
    super(WORKSPACE_DEFAULTS_CONFLICT_MESSAGES[code]);
    this.name = 'CloudWorkspaceDefaultsConflictError';
  }
}
