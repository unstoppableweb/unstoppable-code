export const QUEUE_EDIT_HOLD_ENDED_REASON = 'turn_edit_hold_expired';

export function isQueueEditHoldEnded(details: unknown): boolean {
  return (
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'reason') === QUEUE_EDIT_HOLD_ENDED_REASON
  );
}
