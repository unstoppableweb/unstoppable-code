// Browser-safe URL sensitivity and capability-path redaction shared by the RUM
// sanitizer, the session replay pause and the marketing Data Layer contract.
//
// The one list of URLs that carry a secret. Path secrets live in
// `capability-paths.ts`, which the server reads too; query and fragment
// secrets live here. `isSecretUrl` asks about all of them.

import { REMOTE_CONTROL_PAIRING_PATH } from '@canopy/protocol/remote-control/pairing-link';
import { CALLBACK_URL_PARAM } from './callback-url';
import { isCapabilityPathname } from './capability-paths';

export { redactCapabilityPathname } from './capability-paths';

/** The desktop OAuth hop: PKCE material, a loopback `redirect_uri`, a ticket. */
const DESKTOP_AUTH_PATH = '/desktop-auth';

/**
 * Query parameters (lower case) that are a secret on one route only. Scoped on
 * purpose: `token`, `state` and `intent` are innocuous names elsewhere (a
 * marketplace page has its own `intent`).
 */
const SECRET_QUERY_PARAMS: ReadonlyMap<string, readonly string[]> = new Map([
  // HMAC links in work digest and shared item update emails.
  ['/digests/unsubscribe', ['token']],
  ['/installed-updates/unsubscribe', ['token']],
  // An external agent's OAuth request, waiting for consent.
  ['/account/external-agents/consent', ['state', 'code_challenge']],
  // A single-use Slack connect link.
  ['/slack/connect', ['intent']],
  ['/account/integrations', ['intent']],
  // A GitHub install return that could not be forwarded.
  ['/login', ['state']],
]);

/**
 * The same for every `/api/` route: OAuth codes and states, install states and
 * the storage transfer relay (CAN-7960). No page lives there, but a sign-in
 * bounce carries such a URL, its code unspent, in `callbackURL`.
 */
const API_SECRET_QUERY_PARAMS: readonly string[] = [
  'code',
  'state',
  'code_challenge',
  'token',
];

/**
 * Pre-signed object storage, on any path. Keyed on the signature alone: the
 * algorithm and credential parameters are not secret on their own.
 */
const SIGNED_URL_QUERY_PARAMS: readonly string[] = [
  'x-amz-signature',
  'x-goog-signature',
];

/** Real sign-in bounces nest two or three deep. */
const MAX_CALLBACK_HOPS = 5;

function hasQueryParam(url: URL, names: readonly string[]): boolean {
  return [...url.searchParams.keys()].some((key) =>
    names.includes(key.toLowerCase()),
  );
}

/** A secret in the URL's own query or fragment, not in a callback it names. */
function hasOwnSecret(url: URL): boolean {
  // Raw URLs have not been through Next's trailing-slash normalization.
  const pathname = url.pathname.replace(/\/+$/, '');
  return (
    pathname === DESKTOP_AUTH_PATH ||
    // The QR pairing link (CAN-2938). The page removes the fragment on load,
    // but monitoring can see the URL first.
    (pathname === REMOTE_CONTROL_PAIRING_PATH && url.hash !== '') ||
    hasQueryParam(url, SIGNED_URL_QUERY_PARAMS) ||
    hasQueryParam(
      url,
      pathname.startsWith('/api/')
        ? API_SECRET_QUERY_PARAMS
        : (SECRET_QUERY_PARAMS.get(pathname) ?? []),
    )
  );
}

/**
 * True when the query string or fragment carries a secret and must be removed
 * before RUM receives the URL: the URL's own, or that of the page it returns
 * to. `/login?callbackURL=/pending` is an ordinary funnel URL, while
 * `/login?callbackURL=%2Fdesktop-auth%3Fstate%3D…` carries PKCE material and
 * `/login?callbackURL=%2Finvite%2F…` a whole invite. A callback that cannot be
 * read, or that nests too deep to be a sign-in bounce, counts as a secret.
 */
export function isSensitiveUrl(url: URL): boolean {
  if (hasOwnSecret(url)) return true;
  let current = url;
  for (let hop = 0; hop < MAX_CALLBACK_HOPS; hop += 1) {
    const callback = current.searchParams.get(CALLBACK_URL_PARAM);
    if (!callback) return false;
    try {
      current = new URL(callback, url.origin);
    } catch {
      return true;
    }
    if (isCapabilityPathname(current.pathname) || hasOwnSecret(current)) {
      return true;
    }
  }
  return true;
}

/**
 * True when the URL carries a secret anywhere: path, query or fragment.
 * Session replay writes the raw page URL into its records, so the web recorder
 * is paused while this holds (CAN-9526, CAN-9627).
 */
export function isSecretUrl(url: URL): boolean {
  return isCapabilityPathname(url.pathname) || isSensitiveUrl(url);
}
