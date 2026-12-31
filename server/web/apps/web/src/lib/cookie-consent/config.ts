export const MARKETING_PENDING_CONVERSION_COOKIE =
  'marketing_pending_conversion';

export const MARKETING_PENDING_CONVERSION_MAX_AGE_SECONDS = 1800;

export type ConsentCategory =
  | 'marketing'
  | 'usageAnalytics'
  | 'sessionRecordings';

export type ConsentControl = ConsentCategory | 'alwaysOn';

export type IntegrationId = 'gtm' | 'productActions' | 'sessionReplay';

export interface ConsentOwnedCookie {
  readonly name: string;
  readonly path: string;
}

export interface ConsentIntegration {
  readonly control: ConsentControl;
  readonly description: string;
  readonly ownedCookies: readonly ConsentOwnedCookie[];
}

export const CONSENT_INTEGRATIONS: Readonly<
  Record<IntegrationId, ConsentIntegration>
> = {
  gtm: {
    control: 'marketing',
    description:
      'Google Tag Manager container, including its page views and conversions.',
    ownedCookies: [{ name: MARKETING_PENDING_CONVERSION_COOKIE, path: '/' }],
  },
  productActions: {
    control: 'usageAnalytics',
    description:
      'Product actions in browser monitoring: which features you use, including automatic click actions. Error and performance monitoring are separate and stay on.',
    ownedCookies: [],
  },
  sessionReplay: {
    control: 'sessionRecordings',
    description:
      'Session recordings in browser monitoring. Error and performance monitoring are separate and stay on.',
    ownedCookies: [],
  },
};

export const CONSENT_CATEGORIES: readonly ConsentCategory[] = [
  'marketing',
  'usageAnalytics',
  'sessionRecordings',
];

export interface ConsentCategoryCopy {
  readonly label: string;
  readonly description: string;
}

export const CONSENT_CATEGORY_COPY: Readonly<
  Record<ConsentCategory, ConsentCategoryCopy>
> = {
  marketing: {
    label: 'Marketing tracking',
    description: 'Measures page views and conversions.',
  },
  usageAnalytics: {
    label: 'Usage analytics',
    description: 'Which features you use.',
  },
  sessionRecordings: {
    label: 'Session recordings',
    description: 'Records how you use the site, to improve it.',
  },
};

export const CONSENT_ALWAYS_ACTIVE_COPY: ConsentCategoryCopy = {
  label: 'Always active',
  description: 'Login, security, essentials, performance and attribution.',
};

export const CONSENT_CATEGORY_DEFAULTS: Readonly<
  Record<ConsentCategory, boolean>
> = {
  marketing: false,
  usageAnalytics: false,
  sessionRecordings: false,
};

export const COOKIE_CONSENT_POLICY_VERSION = 1;

export const COOKIE_CONSENT_RETENTION_DAYS = 180;

export const COOKIE_CONSENT_MAX_AGE_SECONDS =
  COOKIE_CONSENT_RETENTION_DAYS * 24 * 60 * 60;

export const COOKIE_CONSENT_MAX_RAW_BYTES = 1024;

export const COOKIE_CONSENT_COOKIE_SUFFIX = 'cookie-preferences';

export const COOKIE_PREFERENCES_FRAGMENT = 'cookie-preferences';

export const COOKIE_PREFERENCES_HREF = `/privacy#${COOKIE_PREFERENCES_FRAGMENT}`;
