/**
 * Core's queued-edit hold refusals, as the web core's `lock` answers them in
 * a `rejected` receipt's reason. The browser maps a reason back to Core's
 * code (CAN-6092), so both sides read this one table.
 */
export const QUEUED_EDIT_HOLD_REJECTIONS = {
  TURN_EDIT_HELD: 'Another acquisition holds the entry.',
  TURN_NOT_QUEUED: 'The entry is no longer queued.',
  TURN_EDIT_HOLD_EXPIRED: 'The hold expired; lock the entry again.',
  TURN_EDIT_HOLD_MISMATCH: 'The acquisition does not hold the entry.',
} as const;
