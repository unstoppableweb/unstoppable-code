export const DELEGATION_MODEL_REJECTION_TTL_MS = 24 * 60 * 60 * 1000;

const MAX_REJECTIONS = 256;

const UNKNOWN_ACCOUNT = 'unknown-account';

interface DelegationModelRejectionKey {
  readonly accountKey?: string;
  readonly modelId: string;
}

const rejections = new Map<string, number>();

function cacheKey(key: DelegationModelRejectionKey): string {
  return JSON.stringify([key.accountKey ?? UNKNOWN_ACCOUNT, key.modelId]);
}

export function recordDelegationModelRejection(
  key: DelegationModelRejectionKey,
  now: number = Date.now(),
): void {
  if (!key.modelId) return;
  const id = cacheKey(key);
  rejections.delete(id);
  rejections.set(id, now + DELEGATION_MODEL_REJECTION_TTL_MS);
  for (const [stale, expiresAt] of Array.from(rejections))
    if (expiresAt <= now) rejections.delete(stale);
  while (rejections.size > MAX_REJECTIONS) {
    const oldest = rejections.keys().next();
    if (oldest.done) break;
    rejections.delete(oldest.value);
  }
}

export function isDelegationModelRejected(
  key: DelegationModelRejectionKey,
  now: number = Date.now(),
): boolean {
  const id = cacheKey(key);
  const expiresAt = rejections.get(id);
  if (expiresAt === undefined) return false;
  if (expiresAt > now) return true;
  rejections.delete(id);
  return false;
}
