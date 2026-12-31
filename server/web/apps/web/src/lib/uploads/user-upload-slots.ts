const activeUploadsByUser = new Map<number, number>();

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
