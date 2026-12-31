export const QUEUED_EDIT_HOLD_REJECTIONS = {
  TURN_EDIT_HELD: 'Another acquisition holds the entry.',
  TURN_NOT_QUEUED: 'The entry is no longer queued.',
  TURN_EDIT_HOLD_EXPIRED: 'The hold expired; lock the entry again.',
  TURN_EDIT_HOLD_MISMATCH: 'The acquisition does not hold the entry.',
} as const;
