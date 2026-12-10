// Browser-safe URL sensitivity and capability-path redaction shared by the RUM
// sanitizer and the marketing Data Layer contract.

import { REMOTE_CONTROL_PAIRING_PATH } from '@canopy/protocol/remote-control/pairing-link';

const DESKTOP_AUTH_PATH = '/desktop-auth';
/**
 * Routes whose `token` query parameter is an HMAC capability: the unsubscribe
 * links and the storage transfer relay (CAN-7960).
 */
const TOKEN_CAPABILITY_PATHS = new Set([
  '/digests/unsubscribe',
  '/digests/unsubscribe/',
  '/installed-updates/unsubscribe',
  '/installed-updates/unsubscribe/',
  '/api/v1/storage/transfers',
  '/api/v1/storage/transfers/',
]);

/**
 * The two pages Better Auth can bounce a desktop connect flow (or a capability
 * page that needs sign-in) through. Both
 * spellings of each are listed because this runs against raw URLs that have not
 * necessarily been through Next's trailing-slash normalization yet.
 */
const DESKTOP_AUTH_REDIRECT_PATHS = new Set([
  '/login',
  '/login/',
  '/two-factor',
  '/two-factor/',
]);

const SIGNED_URL_QUERY_PARAMS = new Set([
  'x-amz-signature',
  'x-goog-signature',
]);

const CAPABILITY_QUERY_PARAMS = new Set(['token']);
const REDACTED_CAPABILITY = '[redacted]';

/**
 * Replace known bearer credentials embedded in path segments.
 *
 * GTM remains resident on these routes under the accepted organization policy,
 * but Canopy does not actively copy a redeemable credential into its own
 * `canopy_page_path` field. Keep this list narrow: ordinary public share ids and
 * authenticated resource ids are useful path dimensions, not capabilities.
 *
 * A shared Bot's page is the exception (CAN-9526): its id is the whole link,
 * "Anyone with the link" Bots are unlisted, so the id opens the Bot for whoever
 * holds it.
 */
export function redactCapabilityPathname(pathname: string): string {
  const segments = pathname.split('/');
  const index = capabilitySegmentIndex(segments);
  if (index === null) return pathname;
  segments[index] = REDACTED_CAPABILITY;
  return segments.join('/');
}

/** True when the pathname is one of the capability routes above. */
export function isCapabilityPathname(pathname: string): boolean {
  return capabilitySegmentIndex(pathname.split('/')) !== null;
}

/** The index of the path segment that is a capability, or null. */
function capabilitySegmentIndex(segments: readonly string[]): number | null {
  if (segments[1] === 'share' && segments[2] === 'digests' && segments[3]) {
    return 3;
  }
  if (segments[1] === 'share' && segments[2] === 'view' && segments[3]) {
    return 3;
  }
  if (segments[1] === 'invite' && segments[2]) {
    return 2;
  }
  if (
    segments[1] === 'portal' &&
    segments[2] === 'plugins' &&
    segments[3] === 'bots' &&
    segments[4]
  ) {
    return 4;
  }
  return null;
}

/**
 * True while the page URL holds a capability: a capability route itself, or a
 * `/login` or `/two-factor` bounce whose same-origin `callbackURL` is one.
 * Session replay writes the raw page URL into its records, so the web recorder
 * is paused while this holds (CAN-9526).
 */
export function isCapabilityUrl(url: URL): boolean {
  if (isCapabilityPathname(url.pathname)) return true;
  if (!DESKTOP_AUTH_REDIRECT_PATHS.has(url.pathname)) return false;
  const callbackUrl = url.searchParams.get('callbackURL');
  if (!callbackUrl) return false;
  try {
    const callback = new URL(callbackUrl, url.origin);
    return (
      callback.origin === url.origin && isCapabilityPathname(callback.pathname)
    );
  } catch {
    return false;
  }
}

function isDesktopAuthPath(pathname: string): boolean {
  return pathname === DESKTOP_AUTH_PATH || pathname === `${DESKTOP_AUTH_PATH}/`;
}

/**
 * True when the URL is a desktop OAuth hop, either directly (`/desktop-auth`)
 * or as the `callbackURL` a `/login` or `/two-factor` bounce is carrying.
 *
 * The nested case is the load-bearing one: `/login?callbackURL=/pending` is an
 * ordinary funnel URL, while
 * `/login?callbackURL=%2Fdesktop-auth%3Fstate%3D…%26code_challenge%3D…` carries
 * PKCE material and a loopback `redirect_uri` inside a single query parameter.
 * Only same-origin callbacks count — an off-origin `callbackURL` is not a URL
 * this app is about to hand secrets to.
 */
export function containsDesktopAuthParams(url: URL): boolean {
  if (isDesktopAuthPath(url.pathname)) {
    return true;
  }
  if (!DESKTOP_AUTH_REDIRECT_PATHS.has(url.pathname)) {
    return false;
  }

  const callbackUrl = url.searchParams.get('callbackURL');
  if (!callbackUrl) {
    return false;
  }
  try {
    const callback = new URL(callbackUrl, url.origin);
    return (
      callback.origin === url.origin && isDesktopAuthPath(callback.pathname)
    );
  } catch {
    return false;
  }
}

/**
 * True when the query string carries a pre-signed object-storage credential.
 * Deliberately keyed on the signature parameter alone: the algorithm and
 * credential parameters are not secret on their own, and the signature is the
 * one that turns the URL into a bearer capability.
 */
export function hasSignedUrlCredentials(url: URL): boolean {
  return [...url.searchParams.keys()].some((key) =>
    SIGNED_URL_QUERY_PARAMS.has(key.toLowerCase()),
  );
}

/**
 * True when the query string carries an HMAC capability: an unsubscribe link
 * (work digests and shared item update emails) or a storage transfer URL.
 * Scoped to those routes on purpose:
 * `token` is a common, innocuous parameter name elsewhere, and treating every
 * `?token=` as a capability would be a much wider claim than their contracts
 * support.
 */
export function hasCapabilityQueryParams(url: URL): boolean {
  if (!TOKEN_CAPABILITY_PATHS.has(url.pathname)) {
    return false;
  }
  return [...url.searchParams.keys()].some((key) =>
    CAPABILITY_QUERY_PARAMS.has(key.toLowerCase()),
  );
}

/**
 * True when the URL is the Remote Control QR pairing page with a fragment
 * still attached (CAN-2938). The fragment carries the 6-digit pairing code;
 * the page scrubs it on load, but RUM can record the initial view first, and
 * the RUM sanitizer otherwise keeps fragments.
 */
export function containsRemoteControlPairingCode(url: URL): boolean {
  const pathname =
    url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
  return pathname === REMOTE_CONTROL_PAIRING_PATH && url.hash !== '';
}

/**
 * The URL predicates as one question: does this URL carry anything that must
 * be removed (query string and fragment) before RUM receives it?
 */
export function isSensitiveUrl(url: URL): boolean {
  return (
    containsDesktopAuthParams(url) ||
    hasSignedUrlCredentials(url) ||
    hasCapabilityQueryParams(url) ||
    containsRemoteControlPairingCode(url)
  );
}
