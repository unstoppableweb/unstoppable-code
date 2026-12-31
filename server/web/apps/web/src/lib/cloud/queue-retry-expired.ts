export const QUEUE_RETRY_EXPIRED_REASON = 'retry_expired';

export function isQueueRetryExpired(details: unknown): boolean {
  return (
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'reason') === QUEUE_RETRY_EXPIRED_REASON
  );
}
