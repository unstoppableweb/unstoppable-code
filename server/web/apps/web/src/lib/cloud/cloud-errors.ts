/** Missing or foreign-owned cloud resource. */
export class CloudNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudNotFoundError';
  }
}
/**
 * A guarded account add (CAN-8460) named an account connection that isn't the
 * caller's own connection of that server.
 */
export class CloudMcpAccountRefError extends Error {
  constructor() {
    super('Not one of your accounts of this connector.');
    this.name = 'CloudMcpAccountRefError';
  }
}
/**
 * A guarded account add (CAN-8460) named the caller's own account of the
 * server, but it is turned off or needs signing in again.
 */
export class CloudMcpAccountUnusableError extends Error {
  constructor() {
    super('This account needs attention first: sign in or turn it on.');
    this.name = 'CloudMcpAccountUnusableError';
  }
}
/**
 * A guarded account add (CAN-8460) would leave a cloud workspace's default
 * plugins past the limits they read back within, so nothing was written.
 */
export class CloudWorkspaceDefaultsLimitError extends Error {
  constructor() {
    super("This project's default plugins are full. Remove one and try again.");
    this.name = 'CloudWorkspaceDefaultsLimitError';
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
