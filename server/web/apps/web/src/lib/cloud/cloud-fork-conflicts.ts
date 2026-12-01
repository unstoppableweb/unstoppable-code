/**
 * The fork route's conflict codes and their copy (CAN-2733, CAN-4002). The
 * web core's fork names the same code, so its refusal reads as the route's
 * (CAN-6924).
 */
export const CLOUD_FORK_CONFLICT_MESSAGES = {
  continuation_receipt_conflict:
    "This chat can't continue here. Fork it to keep working.",
  terminal_chat_state_changed:
    'This chat is no longer timed out. Reload and try again.',
} as const;
