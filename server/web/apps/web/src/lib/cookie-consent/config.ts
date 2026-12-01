// The single place that answers "what does this app do with consent?".
//
// Categories, the integration registry, category copy, the policy version, and
// retention live here so a developer can change WHICH integrations the banner
// controls without hunting for cookie-name checks scattered through the app.
// The persisted wire shape and its validation live in `./preferences`.
//
// Browser-safe and dependency-free: no `process.env`, no `next/headers`, no
// React. Both the server halves (root layout, route handlers, the signup hook)
// and the browser store import this module.

/**
 * Client-consumed marker for a conversion completed across a full-document
 * navigation: set by the server for a signup's auth redirect, and by the
 * browser for an installer that opens `/download/started`. Declared here, not
 * with the marketing tags, because its consent integration owns it.
 */
export const MARKETING_PENDING_CONVERSION_COOKIE =
  'marketing_pending_conversion';

/**
 * 30 minutes: long enough to survive a slow OAuth round trip and the post-auth
 * redirect chain, short enough that a stale marker cannot resurface as a
 * phantom conversion in a later session.
 */
export const MARKETING_PENDING_CONVERSION_MAX_AGE_SECONDS = 1800;

/** The optional categories a visitor can independently allow or refuse. */
export type ConsentCategory =
  | 'marketing'
  | 'usageAnalytics'
  | 'sessionRecordings';

/**
 * What gates an integration. `alwaysOn` is the escape hatch for things that are
 * not consent-gated at all (sign-in, security, performance monitoring,
 * first-party attribution) but still need to be listed so the preferences
 * dialog can describe them honestly.
 */
export type ConsentControl = ConsentCategory | 'alwaysOn';

/** Every integration whose behavior this registry governs. */
export type IntegrationId = 'gtm' | 'productActions' | 'sessionReplay';

/**
 * A cookie this integration is known to write, recorded so it can be cleared
 * when consent is withdrawn.
 *
 * `path` must match the write exactly or the delete silently no-ops — the same
 * trap documented on `clearCookie` in the marketing tags conversions module.
 *
 * Register only cookies whose ownership has been VERIFIED. Listing a cookie is
 * housekeeping, never enforcement: deleting a cookie does not stop the code
 * that writes it. See {@link ConsentIntegration}.
 */
export interface ConsentOwnedCookie {
  readonly name: string;
  readonly path: string;
}

/**
 * One controlled integration.
 *
 * **Adding an entry here does not enforce anything.** Every integration needs a
 * matching enforcement adapter at its producer boundary — the place that
 * actually loads the SDK or pushes the event — that consults
 * {@link isIntegrationAllowed} before acting. A registry entry with no adapter
 * is a documentation-only claim, and the banner would be lying.
 *
 * `ownedCookies` is best-effort cleanup of markers this application controls.
 * Third-party vendors create cookies outside that control, and historical
 * vendor data is not deleted by withdrawing consent.
 */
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
    // The pending conversion marker. The browser monitoring's shared cookie is
    // deliberately ABSENT from every entry below: monitoring is not consent
    // gated, and deleting that cookie would break error and performance
    // monitoring for a visitor who only refused recordings.
    ownedCookies: [{ name: MARKETING_PENDING_CONVERSION_COOKIE, path: '/' }],
  },
  productActions: {
    control: 'usageAnalytics',
    description:
      'Product actions in browser monitoring: which features you use, including automatic click actions. Error and performance monitoring are separate and stay on.',
    // Product actions ride the shared monitoring session; they own no cookie.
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

/**
 * Category copy, kept next to the mappings it describes so a registry change
 * and the sentence shown to the visitor move together.
 */
export const CONSENT_CATEGORY_COPY: Readonly<
  Record<ConsentCategory, ConsentCategoryCopy>
> = {
  marketing: {
    label: 'Marketing tracking',
    description: 'Allows marketing tags to measure page views and conversions.',
  },
  usageAnalytics: {
    label: 'Usage analytics',
    description: 'Which features you use.',
  },
  sessionRecordings: {
    label: 'Session recordings',
    description:
      'Allows recordings of how you use the site to help improve the experience.',
  },
};

/** The read-only row in the preferences dialog. */
export const CONSENT_ALWAYS_ACTIVE_COPY: ConsentCategoryCopy = {
  label: 'Always active',
  description:
    'Sign-in, security, essential features, performance monitoring, and first-party attribution.',
};

/**
 * Every optional category starts OFF. An undecided visitor is treated exactly
 * like a rejecting one, so nothing optional runs before an explicit choice.
 */
export const CONSENT_CATEGORY_DEFAULTS: Readonly<
  Record<ConsentCategory, boolean>
> = {
  marketing: false,
  usageAnalytics: false,
  sessionRecordings: false,
};

/**
 * Bump ONLY when a category's purpose materially expands.
 *
 * A stored preference whose version does not match is treated as undecided, so
 * the visitor is asked again rather than having old consent silently stretched
 * to cover something they never agreed to. A bump re-prompts every visitor;
 * that cost is the point.
 */
export const COOKIE_CONSENT_POLICY_VERSION = 1;

/** Retention for the preference cookie itself. */
export const COOKIE_CONSENT_RETENTION_DAYS = 180;

export const COOKIE_CONSENT_MAX_AGE_SECONDS =
  COOKIE_CONSENT_RETENTION_DAYS * 24 * 60 * 60;

/**
 * Upper bound on the raw cookie value before any decoding is attempted.
 *
 * The real document is well under 100 bytes; 1 KB is generous headroom that
 * still refuses to hand an attacker-sized string to `decodeURIComponent` and
 * `JSON.parse`.
 */
export const COOKIE_CONSENT_MAX_RAW_BYTES = 1024;

/** Suffix appended to the brand id to form the cookie name. */
export const COOKIE_CONSENT_COOKIE_SUFFIX = 'cookie-preferences';

/** The fragment that opens the preferences dialog from the privacy page. */
export const COOKIE_PREFERENCES_FRAGMENT = 'cookie-preferences';

/** Where any surface without the banner sends a visitor to change choices. */
export const COOKIE_PREFERENCES_HREF = `/privacy#${COOKIE_PREFERENCES_FRAGMENT}`;
