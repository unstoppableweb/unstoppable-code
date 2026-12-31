const RECONCILE_MESSAGES = {
  retry: "Couldn't update this chat's plugins. Try again.",
  too_large:
    "Couldn't update this chat's plugins because they're too large. Remove a plugin, then try again.",
  revoked_content:
    "This chat uses a skill or plugin that's no longer available. Remove it in Plugins, then try again.",
} as const;

export class CloudCapabilityReconcileError extends Error {
  readonly code = 'CLOUD_CAPABILITY_RECONCILE_FAILED' as const;
  readonly retryAfterSeconds = 2;

  constructor(
    readonly reason: 'retry' | 'too_large' | 'revoked_content' = 'retry',
  ) {
    super(RECONCILE_MESSAGES[reason]);
    this.name = 'CloudCapabilityReconcileError';
  }
}
