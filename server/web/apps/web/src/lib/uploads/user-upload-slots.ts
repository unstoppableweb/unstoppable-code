/**
 * Shared per-user concurrency limiter for upload flows.
 *
 * One module-level map backs every caller (cloud chat attachments, cloud
 * workspace files, portal chat attachments, ...) so a user's concurrent
 * uploads are capped across all of them together rather than per feature.
 */
const activeUploadsByUser = new Map<number, number>();

/**
 * Attempts to reserve one of `maxConcurrent` upload slots for `userId`.
 * Returns a release function on success, or `null` when the user already has
 * `maxConcurrent` uploads in flight. The release function is idempotent-safe
 * per call site: call it exactly once when the upload finishes or fails.
 */
export function acquireUserUploadSlot(
  userId: number,
  maxConcurrent: number,
): (() => void) | null {
  const active = activeUploadsByUser.get(userId) ?? 0;
  if (active >= maxConcurrent) return null;
  activeUploadsByUser.set(userId, active + 1);
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    const remaining = (activeUploadsByUser.get(userId) ?? 1) - 1;
    if (remaining <= 0) activeUploadsByUser.delete(userId);
    else activeUploadsByUser.set(userId, remaining);
  };
}
