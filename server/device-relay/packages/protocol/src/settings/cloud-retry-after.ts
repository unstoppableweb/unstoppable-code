export interface RetryAfterHeaders {
  get(name: string): string | null;
}

const MAX_RETRY_AFTER_SECONDS = 30;

export function readRetryAfterSeconds(
  headers: RetryAfterHeaders,
): number | null {
  const raw = headers.get('Retry-After');
  if (raw === null) return null;
  const value = raw.trim();
  if (!/^[0-9]+$/.test(value)) return null;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds, MAX_RETRY_AFTER_SECONDS);
}
