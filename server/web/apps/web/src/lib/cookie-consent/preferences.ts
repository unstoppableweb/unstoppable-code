// Pure parsing, serialization, and eligibility for the consent cookie.
//
// No `document`, no `process.env`, no `next/headers`: the server reads the
// cookie from the request and the browser reads it from `document.cookie`, and
// both must reach the SAME verdict from the same bytes. Keeping the decision
// here is what prevents a server-rendered grant from disagreeing with the
// browser store and producing a hydration-time window where tracking runs.

import {
  CONSENT_INTEGRATIONS,
  COOKIE_CONSENT_COOKIE_SUFFIX,
  COOKIE_CONSENT_MAX_RAW_BYTES,
  COOKIE_CONSENT_POLICY_VERSION,
  COOKIE_CONSENT_RETENTION_DAYS,
  type ConsentCategory,
  type ConsentOwnedCookie,
  type IntegrationId,
} from '@/lib/cookie-consent/config';

import {
  parseCookiePreferencesWithPolicy,
  type CookiePreferences,
  type CookiePreferencesPolicy,
} from './parse-preferences';
export type { CookiePreferences } from './parse-preferences';

/**
 * The fields a visitor actually chooses. A fresh decision always carries
 * `usageAnalytics`; only a stored legacy cookie lacks it.
 */
export type ConsentChoices = Pick<
  CookiePreferences,
  'marketing' | 'sessionRecordings'
> &
  Required<Pick<CookiePreferences, 'usageAnalytics'>>;

/** A stored decision's choices; `usageAnalytics` may be absent (legacy). */
export type StoredConsentChoices = Pick<
  CookiePreferences,
  'marketing' | 'usageAnalytics' | 'sessionRecordings'
>;

const RETENTION_MS = COOKIE_CONSENT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

/**
 * Tolerated clock skew for a timestamp that is in the future.
 *
 * A visitor whose clock is a few hours fast should keep their choice; a value
 * years ahead would otherwise never age out, which is exactly how a forged or
 * corrupt cookie would pin consent on forever.
 */
const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

const BRAND_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/**
 * `${brandId}-cookie-preferences`.
 *
 * Brand ids come from the compile-time brand registry and always match
 * {@link BRAND_ID_PATTERN}; the sanitizer is defense against a future brand id
 * that does not, because an unsanitized value would end up in a `Set-Cookie`
 * name and in `document.cookie`.
 */
export function cookiePreferencesName(brandId: string): string {
  const normalized = brandId.trim().toLowerCase();
  const safe = BRAND_ID_PATTERN.test(normalized)
    ? normalized
    : normalized.replace(/[^a-z0-9-]/g, '-').replace(/^-+/, '');
  return `${safe.length > 0 ? safe : 'brand'}-${COOKIE_CONSENT_COOKIE_SUFFIX}`;
}

export const COOKIE_PREFERENCES_PARSE_POLICY: CookiePreferencesPolicy = {
  version: COOKIE_CONSENT_POLICY_VERSION,
  maxRawBytes: COOKIE_CONSENT_MAX_RAW_BYTES,
  retentionMs: RETENTION_MS,
  maxFutureSkewMs: MAX_FUTURE_SKEW_MS,
};

/**
 * Strict, fail-closed parse of an untrusted cookie value.
 *
 * Every rejection path returns `null`, which means UNDECIDED — both optional
 * categories off. Missing, oversized, malformed, expired, and
 * unsupported-version values are all the same answer on purpose: there is no
 * state in which a value we cannot fully validate grants consent.
 *
 * Unknown fields are ignored rather than merged, so a value carrying a category
 * this build does not know about cannot grant it.
 */
export function parseCookiePreferences(
  raw: string | null | undefined,
  now: number = Date.now(),
): CookiePreferences | null {
  return parseCookiePreferencesWithPolicy(
    raw,
    now,
    COOKIE_PREFERENCES_PARSE_POLICY,
  );
}

/** URI-encoded JSON, matching what {@link parseCookiePreferences} expects. */
export function serializeCookiePreferences(value: CookiePreferences): string {
  return encodeURIComponent(
    JSON.stringify({
      version: value.version,
      updatedAt: value.updatedAt,
      marketing: value.marketing,
      ...(value.usageAnalytics === undefined
        ? {}
        : { usageAnalytics: value.usageAnalytics }),
      sessionRecordings: value.sessionRecordings,
    }),
  );
}

/** Stamps a fresh decision at the current policy version. */
export function createCookiePreferences(
  choices: ConsentChoices,
  now: number = Date.now(),
): CookiePreferences {
  return {
    version: COOKIE_CONSENT_POLICY_VERSION,
    updatedAt: Math.floor(now),
    marketing: choices.marketing === true,
    usageAnalytics: choices.usageAnalytics === true,
    sessionRecordings: choices.sessionRecordings === true,
  };
}

/** Whether a stored decision has aged past retention as of `now`. */
export function isCookiePreferencesExpired(
  preferences: CookiePreferences,
  now: number = Date.now(),
): boolean {
  return now - preferences.updatedAt > RETENTION_MS;
}

/**
 * Whether a category is allowed. `null` preferences (undecided) mean the
 * category default, and every default is `false`; so does a legacy cookie
 * without `usageAnalytics`.
 */
export function isCategoryAllowed(
  category: ConsentCategory,
  preferences: CookiePreferences | null,
): boolean {
  if (preferences === null) return false;
  return preferences[category] === true;
}

/**
 * THE eligibility question, for every producer boundary.
 *
 * An unknown integration id returns `false`: a caller asking about something
 * the registry does not describe has no consent to point at.
 */
export function isIntegrationAllowed(
  integration: IntegrationId,
  preferences: CookiePreferences | null,
): boolean {
  const entry = CONSENT_INTEGRATIONS[integration];
  if (!entry) return false;
  if (entry.control === 'alwaysOn') return true;
  return isCategoryAllowed(entry.control, preferences);
}

/** Whether two decisions carry the same choices, ignoring the timestamp. */
export function sameConsentChoices(
  a: StoredConsentChoices | null,
  b: StoredConsentChoices | null,
): boolean {
  if (a === null || b === null) return a === b;
  // Absent (never asked) and `false` differ: saving `false` over a legacy
  // cookie records the answer.
  return (
    a.marketing === b.marketing &&
    a.usageAnalytics === b.usageAnalytics &&
    a.sessionRecordings === b.sessionRecordings
  );
}

/**
 * Application-owned cookies that may be cleared under `preferences`.
 *
 * Cleanup only. The producer of each cookie must be stopped by its own
 * enforcement adapter; see {@link ConsentIntegration}.
 */
export function deniedIntegrationCookies(
  preferences: CookiePreferences | null,
): readonly ConsentOwnedCookie[] {
  const cookies: ConsentOwnedCookie[] = [];
  for (const [id, entry] of Object.entries(CONSENT_INTEGRATIONS)) {
    const integrationId: IntegrationId | undefined = isIntegrationId(id)
      ? id
      : undefined;
    if (integrationId === undefined) continue;
    if (isIntegrationAllowed(integrationId, preferences)) continue;
    cookies.push(...entry.ownedCookies);
  }
  return cookies;
}

function isIntegrationId(value: string): value is IntegrationId {
  return Object.prototype.hasOwnProperty.call(CONSENT_INTEGRATIONS, value);
}
