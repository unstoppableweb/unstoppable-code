export class CloudNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudNotFoundError';
  }
}
export class CloudMcpAccountRefError extends Error {
  constructor() {
    super('Not one of your accounts of this connector.');
    this.name = 'CloudMcpAccountRefError';
  }
}
export class CloudMcpAccountUnusableError extends Error {
  constructor() {
    super('This account needs attention first: sign in or turn it on.');
    this.name = 'CloudMcpAccountUnusableError';
  }
}
export class CloudWorkspaceDefaultsLimitError extends Error {
  constructor() {
    super("This project's default plugins are full. Remove one and try again.");
    this.name = 'CloudWorkspaceDefaultsLimitError';
  }
}
export class CloudLifecycleConflictError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'CloudLifecycleConflictError';
  }
}

export class CloudChatSessionChangedError extends Error {
  constructor(chatId: string) {
    super(
      `cloud chat ${chatId} moved to another Core session before its turn was sent`,
    );
    this.name = 'CloudChatSessionChangedError';
  }
}

export const WORKSPACE_DEFAULTS_CONFLICT_CODES = {
  changed: 'workspace_defaults_changed',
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
