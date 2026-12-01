/**
 * A queued message's command retried after Core forgot its first attempt: the
 * web core answers it as a revision conflict with this reason, and the
 * browser reads the queue again and says so (CAN-7196).
 */
export const QUEUE_RETRY_EXPIRED_REASON = 'retry_expired';

/** Whether a refusal's details name an expired retry. */
export function isQueueRetryExpired(details: unknown): boolean {
  return (
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'reason') === QUEUE_RETRY_EXPIRED_REASON
  );
}
