/**
 * A queued edit refused because its hold ended (Core's TURN_EDIT_HOLD_EXPIRED,
 * expired or released): the web core adds this reason, and the browser drops
 * the edit's replay, since an edit under an ended hold never lands (CAN-7196).
 */
export const QUEUE_EDIT_HOLD_ENDED_REASON = 'turn_edit_hold_expired';

/** Whether a refusal's details name an ended edit hold. */
export function isQueueEditHoldEnded(details: unknown): boolean {
  return (
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'reason') === QUEUE_EDIT_HOLD_ENDED_REASON
  );
}
