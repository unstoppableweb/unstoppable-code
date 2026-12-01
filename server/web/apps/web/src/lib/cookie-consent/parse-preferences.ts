/** Portable parser also embedded in standalone HTML: keep runtime dependencies local. */
export interface CookiePreferences {
  version: 1;
  updatedAt: number;
  marketing: boolean;
  /**
   * Absent when the cookie predates the Usage analytics category: never asked,
   * which differs from a stored `false`. Enforcement treats absent as off.
   */
  usageAnalytics?: boolean;
  sessionRecordings: boolean;
}
export interface CookiePreferencesPolicy {
  version: CookiePreferences['version'];
  maxRawBytes: number;
  retentionMs: number;
  maxFutureSkewMs: number;
}
export function parseCookiePreferencesWithPolicy(
  raw: string | null | undefined,
  now: number,
  policy: CookiePreferencesPolicy,
): CookiePreferences | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (new TextEncoder().encode(raw).length > policy.maxRawBytes) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeURIComponent(raw));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return null;
  if (!('version' in parsed) || parsed.version !== policy.version) return null;
  if (!('updatedAt' in parsed) || typeof parsed.updatedAt !== 'number')
    return null;
  const updatedAt = parsed.updatedAt;
  if (
    !Number.isFinite(updatedAt) ||
    !Number.isInteger(updatedAt) ||
    updatedAt <= 0
  )
    return null;
  if (
    updatedAt > now + policy.maxFutureSkewMs ||
    now - updatedAt > policy.retentionMs
  )
    return null;
  if (!('marketing' in parsed) || typeof parsed.marketing !== 'boolean')
    return null;
  if (
    !('sessionRecordings' in parsed) ||
    typeof parsed.sessionRecordings !== 'boolean'
  )
    return null;
  // Optional: a legacy two-key cookie is still a decision. Present but not a
  // boolean rejects the whole cookie.
  let usageAnalytics: boolean | undefined;
  if ('usageAnalytics' in parsed) {
    if (typeof parsed.usageAnalytics !== 'boolean') return null;
    usageAnalytics = parsed.usageAnalytics;
  }
  return {
    version: policy.version,
    updatedAt,
    marketing: parsed.marketing,
    ...(usageAnalytics === undefined ? {} : { usageAnalytics }),
    sessionRecordings: parsed.sessionRecordings,
  };
}
