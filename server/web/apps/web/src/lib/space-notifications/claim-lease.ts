/** How long a committed delivery claim fences preference changes. Provider
 * calls normally finish in seconds; after the lease lapses an unfinished
 * claim is treated as an uncertain handoff (never replayed) and no longer
 * blocks saves. A provider call that outlives the lease could still land
 * after a later save, which is the accepted residual risk of not holding a
 * lock across external I/O. */
export const SPACE_NOTIFICATION_CLAIM_LEASE_MS = 2 * 60 * 1000;
