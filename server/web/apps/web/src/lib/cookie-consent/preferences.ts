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

export type ConsentChoices = Pick<
  CookiePreferences,
  'marketing' | 'sessionRecordings'
> &
  Required<Pick<CookiePreferences, 'usageAnalytics'>>;

export type StoredConsentChoices = Pick<
  CookiePreferences,
  'marketing' | 'usageAnalytics' | 'sessionRecordings'
>;

const RETENTION_MS = COOKIE_CONSENT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

const BRAND_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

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

export function isCookiePreferencesExpired(
  preferences: CookiePreferences,
  now: number = Date.now(),
): boolean {
  return now - preferences.updatedAt > RETENTION_MS;
}

export function isCategoryAllowed(
  category: ConsentCategory,
  preferences: CookiePreferences | null,
): boolean {
  if (preferences === null) return false;
  return preferences[category] === true;
}

export function isIntegrationAllowed(
  integration: IntegrationId,
  preferences: CookiePreferences | null,
): boolean {
  const entry = CONSENT_INTEGRATIONS[integration];
  if (!entry) return false;
  if (entry.control === 'alwaysOn') return true;
  return isCategoryAllowed(entry.control, preferences);
}

export function sameConsentChoices(
  a: StoredConsentChoices | null,
  b: StoredConsentChoices | null,
): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.marketing === b.marketing &&
    a.usageAnalytics === b.usageAnalytics &&
    a.sessionRecordings === b.sessionRecordings
  );
}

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
