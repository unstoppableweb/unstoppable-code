const RECONCILE_MESSAGES = {
  retry: "Couldn't update this chat's plugins. Try again.",
  too_large:
    "Couldn't update this chat's plugins because they're too large. Remove a plugin, then try again.",
  // Never named: the owner no longer has access to it.
  revoked_content:
    "This chat uses a skill or plugin that's no longer available. Remove it in Plugins, then try again.",
} as const;

/**
 * The pre-turn capability reconciliation could not rebuild a chat whose
 * bundle still carries something its workspace defaults have since dropped
 * (REG-3015), or reaches a server the account turned off at its own URL. The
 * turn is refused rather than sent with a capability the owner removed;
 * nothing about the turn is persisted, so the client retries it as is.
 * `too_large` means the rebuild cannot fit the selection: retrying alone never
 * helps, so the message points at removing a plugin, which the picker can
 * always do (REG-3042). `revoked_content` means the bundle carries a skill
 * or plugin the owner lost access to and no bundle without it could be
 * staged; Remove in the picker unblocks the chat. A leaf module, so the send routes and their tests
 * share the one class production throws.
 */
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
