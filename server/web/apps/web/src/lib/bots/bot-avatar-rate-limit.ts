// Per-process fixed windows: each person stores at most 30 Bot pictures an
// hour. Each new picture costs a decode, a write and a safety check, and a
// desktop uploads one only when a Bot's picture changes or after a restart.
// Budgets reset on restart and are independent per replica.
const WINDOW_MS = 60 * 60_000;
const MAX_UPLOADS_PER_WINDOW = 30;
const MAX_TRACKED_USERS = 10_000;

interface Window {
  count: number;
  resetAt: number;
}

const windows = new Map<number, Window>();

export function consumeBotAvatarUploadRateLimit(
  userId: number,
  now = Date.now(),
): { readonly limited: boolean; readonly retryAfterSeconds: number } {
  const existing = windows.get(userId);
  const window =
    existing !== undefined && existing.resetAt > now
      ? existing
      : { count: 0, resetAt: now + WINDOW_MS };
  window.count += 1;
  windows.delete(userId);
  while (windows.size >= MAX_TRACKED_USERS) {
    const oldest = windows.keys().next();
    if (oldest.done === true) break;
    windows.delete(oldest.value);
  }
  windows.set(userId, window);
  return {
    limited: window.count > MAX_UPLOADS_PER_WINDOW,
    retryAfterSeconds: Math.max(1, Math.ceil((window.resetAt - now) / 1000)),
  };
}
