/**
 * Recovery storage for the desktop OAuth connect callback.
 *
 * The desktop app opens `/desktop-auth?state=...&code_challenge=...` and the
 * signed-out flow threads that full URL through `/login?callbackURL=...`, the
 * auth provider round trip, `/auth-complete`, and optionally `/two-factor`.
 * Several of those hops have historically decoded or dropped the nested query
 * (see `resolveCallbackURL` in `auth-complete-service.ts`), which strands the
 * user on `/desktop-auth` with no params and a terminal error even though
 * their web session was created.
 *
 * The request proxy captures a validated callback in a short-lived HTTP-only
 * cookie before redirecting to login, so recovery does not depend on client
 * JavaScript or on the provider preserving nested query strings. The login
 * page also keeps the prior `sessionStorage` fallback (the same pattern the
 * 2FA gate uses in `auth-redirect.ts`).
 */

import {
  parseDesktopAuthParams,
  type RawDesktopAuthParams,
} from '@/lib/desktop-auth-params';
import { validateLoopbackRedirectUri } from '@/lib/desktop-loopback-redirect';
import { isSafeReturnPath } from '@/lib/safe-return-path';

const DESKTOP_AUTH_PATH = '/desktop-auth';
export const DESKTOP_AUTH_RECOVERY_PATH = `${DESKTOP_AUTH_PATH}/recovery`;

/** Namespaced `sessionStorage` key holding the stashed desktop-auth callback. */
export const DESKTOP_AUTH_CALLBACK_STORAGE_KEY = 'canopy.desktop_auth_callback';

/**
 * Prefix for state-bound HTTP-only recovery cookies written by the request
 * proxy before web sign-in. Unlike sessionStorage, these are captured before
 * any client code or provider redirect runs and can be restored by the
 * server-rendered consent page without concurrent flows overwriting each other.
 */
export const DESKTOP_AUTH_CALLBACK_COOKIE_PREFIX =
  'canopy.desktop_auth_continuation.';

/**
 * Stash lifetime. The desktop app abandons a pending OAuth login after 10
 * minutes, so a stash older than this can only replay a dead attempt.
 */
export const DESKTOP_AUTH_CALLBACK_TTL_MS = 15 * 60_000;
export const DESKTOP_AUTH_CALLBACK_COOKIE_MAX_AGE_SECONDS =
  DESKTOP_AUTH_CALLBACK_TTL_MS / 1000;

// Leave room for cookie attributes and other cookies under common 4 KiB
// per-cookie limits. A normal desktop callback is well below this ceiling.
const DESKTOP_AUTH_CALLBACK_COOKIE_VALUE_MAX_LENGTH = 3_500;
const DESKTOP_AUTH_CALLBACK_COOKIE_NAME_MAX_LENGTH = 200;
const DESKTOP_AUTH_CALLBACK_COOKIE_VERSION = 2;

interface StashPayload {
  callbackURL: string;
  storedAt: number;
}

interface RecoveryCookiePayload extends StashPayload {
  version: typeof DESKTOP_AUTH_CALLBACK_COOKIE_VERSION;
  state: string;
}

export interface DesktopAuthRecoveryCookie {
  name: string;
  value: string;
}

/**
 * True when a sanitized internal callback path targets the desktop-auth
 * consent page.
 */
export function isDesktopAuthCallback(callbackURL: string): boolean {
  // Same-origin relative paths only, by the one rule every return target
  // shares (`safe-return-path.ts`), so this cannot drift from sign-in's.
  if (!isSafeReturnPath(callbackURL)) return false;
  return (
    new URL(callbackURL, 'http://localhost').pathname === DESKTOP_AUTH_PATH
  );
}

/**
 * Undo NextURL's nested-loopback normalization for the desktop OAuth callback.
 *
 * Next.js replaces the first loopback hostname it finds anywhere in a URL with
 * `localhost`. On a hosted request the first match is the nested desktop
 * `redirect_uri`, so the proxy sees `http://localhost:<port>/...` even though
 * the desktop sent the required `http://127.0.0.1:<port>/...` URI. Local tests
 * historically hid this because their outer origin was itself loopback and
 * consumed NextURL's single replacement first.
 *
 * This is deliberately a transport-only repair, not a relaxation of the OAuth
 * redirect allowlist. Only a value that becomes the already-approved redirect
 * after replacing the exact localhost authority is restored; every other
 * localhost URL remains invalid.
 */
export function restoreNextNormalizedDesktopAuthCallback(
  callbackURL: string,
): string {
  if (!isDesktopAuthCallback(callbackURL)) return callbackURL;

  try {
    const callback = new URL(callbackURL, 'http://localhost');
    const redirectUri = callback.searchParams.get('redirect_uri');
    if (!redirectUri?.startsWith('http://localhost:')) return callbackURL;

    const restoredRedirectUri = redirectUri.replace(
      'http://localhost:',
      'http://127.0.0.1:',
    );
    if (!validateLoopbackRedirectUri(restoredRedirectUri)) return callbackURL;

    callback.searchParams.set('redirect_uri', restoredRedirectUri);
    return `${callback.pathname}${callback.search}${callback.hash}`;
  } catch {
    return callbackURL;
  }
}

/**
 * Reduce a desktop callback to the opaque state needed after web sign-in.
 *
 * The full PKCE request is already stored in a validated, state-bound HTTP-only
 * continuation cookie by the request proxy. Threading that long request through
 * a third-party OAuth provider as a nested `callbackURL` made the first signed-
 * out attempt depend on every redirect preserving two layers of query encoding.
 * Carrying only `state` lets the desktop page select the exact server-side
 * continuation after sign-in, while non-desktop and malformed callbacks remain
 * unchanged.
 */
export function compactDesktopAuthCallbackForSignIn(
  callbackURL: string,
): string {
  if (!isDesktopAuthCallback(callbackURL)) return callbackURL;
  try {
    const params = readCallbackParams(callbackURL);
    const parsed = params ? parseDesktopAuthParams(params) : null;
    if (!parsed) return callbackURL;
    return `${DESKTOP_AUTH_PATH}?${new URLSearchParams({
      state: parsed.state,
    }).toString()}`;
  } catch {
    return callbackURL;
  }
}

function readCallbackParams(callbackURL: string): RawDesktopAuthParams | null {
  if (!isDesktopAuthCallback(callbackURL)) return null;
  const params: RawDesktopAuthParams = {};
  for (const [key, value] of new URL(
    callbackURL,
    'http://localhost',
  ).searchParams.entries()) {
    params[key] = value;
  }
  return params;
}

function encodeBase64Url(value: string): string {
  const binary = encodeURIComponent(value).replace(
    /%([0-9A-F]{2})/g,
    (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)),
  );
  return btoa(binary)
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

function decodeBase64Url(value: string): string | null {
  try {
    const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    const binary = atob(padded);
    const encoded = Array.from(
      binary,
      (character) =>
        `%${character.charCodeAt(0).toString(16).padStart(2, '0')}`,
    ).join('');
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

/**
 * Encode a complete, validated desktop callback for the short-lived recovery
 * cookie. Invalid or unusually large callbacks are deliberately not persisted.
 */
export function getDesktopAuthCallbackCookieName(state: string): string | null {
  const normalizedState = state.trim();
  if (!normalizedState) return null;
  const name = `${DESKTOP_AUTH_CALLBACK_COOKIE_PREFIX}${encodeBase64Url(normalizedState)}`;
  return name.length <= DESKTOP_AUTH_CALLBACK_COOKIE_NAME_MAX_LENGTH
    ? name
    : null;
}

export function createDesktopAuthCallbackCookie(
  callbackURL: string,
): DesktopAuthRecoveryCookie | null {
  const params = readCallbackParams(callbackURL);
  const parsed = params ? parseDesktopAuthParams(params) : null;
  if (!parsed) return null;

  const name = getDesktopAuthCallbackCookieName(parsed.state);
  if (!name) return null;
  const payload: RecoveryCookiePayload = {
    version: DESKTOP_AUTH_CALLBACK_COOKIE_VERSION,
    callbackURL,
    state: parsed.state,
    storedAt: Date.now(),
  };
  const value = encodeBase64Url(JSON.stringify(payload));
  return value.length <= DESKTOP_AUTH_CALLBACK_COOKIE_VALUE_MAX_LENGTH
    ? { name, value }
    : null;
}

function readRecoveryCookieEntry(
  cookieValue: string | undefined,
  now = Date.now(),
): RecoveryCookiePayload | null {
  if (!cookieValue) return null;
  const decoded = decodeBase64Url(cookieValue);
  if (!decoded) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(decoded);
  } catch {
    return null;
  }
  if (
    typeof payload !== 'object' ||
    payload === null ||
    !('version' in payload) ||
    payload.version !== DESKTOP_AUTH_CALLBACK_COOKIE_VERSION ||
    !('callbackURL' in payload) ||
    typeof payload.callbackURL !== 'string' ||
    !('state' in payload) ||
    typeof payload.state !== 'string' ||
    !('storedAt' in payload) ||
    typeof payload.storedAt !== 'number' ||
    now - payload.storedAt > DESKTOP_AUTH_CALLBACK_TTL_MS ||
    payload.storedAt > now
  ) {
    return null;
  }

  const params = readCallbackParams(payload.callbackURL);
  const parsed = params ? parseDesktopAuthParams(params) : null;
  if (!parsed || parsed.state !== payload.state) return null;
  const entry: RecoveryCookiePayload = {
    version: DESKTOP_AUTH_CALLBACK_COOKIE_VERSION,
    callbackURL: payload.callbackURL,
    state: payload.state,
    storedAt: payload.storedAt,
  };
  return entry;
}

/**
 * Decode an unambiguous server-side recovery cookie into raw query params.
 * Multiple live entries deliberately fail closed: only the tab-scoped stash
 * can identify which concurrent desktop OAuth flow owns the current page.
 */
export function readDesktopAuthCallbackCookieParams(
  cookies: readonly DesktopAuthRecoveryCookie[],
  survivingState?: string,
): RawDesktopAuthParams | null {
  const expectedName = survivingState
    ? getDesktopAuthCallbackCookieName(survivingState)
    : null;
  if (survivingState && !expectedName) return null;

  const candidates = cookies.filter((cookie) =>
    expectedName
      ? cookie.name === expectedName
      : cookie.name.startsWith(DESKTOP_AUTH_CALLBACK_COOKIE_PREFIX),
  );
  const entries = candidates
    .map((cookie) => readRecoveryCookieEntry(cookie.value))
    .filter((entry) => entry !== null);
  if (entries.length !== 1) return null;
  if (survivingState && entries[0].state !== survivingState.trim()) return null;
  return readCallbackParams(entries[0].callbackURL);
}

/** Persist the desktop-auth callback before the sign-in round trip. */
export function stashDesktopAuthCallback(callbackURL: string): void {
  if (typeof window === 'undefined') return;
  const params = readCallbackParams(callbackURL);
  if (!params || !parseDesktopAuthParams(params)) return;
  const payload: StashPayload = { callbackURL, storedAt: Date.now() };
  try {
    window.sessionStorage.setItem(
      DESKTOP_AUTH_CALLBACK_STORAGE_KEY,
      JSON.stringify(payload),
    );
  } catch {
    // sessionStorage can throw (private mode / disabled storage); the flow
    // simply falls back to the query-string threading.
  }
}

/**
 * Read the stashed desktop-auth callback's raw query params, or `null` when
 * nothing usable is stashed (missing, expired, malformed, or not a
 * desktop-auth path).
 */
export function readDesktopAuthCallbackParams(): Record<
  string,
  string | undefined
> | null {
  if (typeof window === 'undefined') return null;
  let raw: string | null;
  try {
    raw = window.sessionStorage.getItem(DESKTOP_AUTH_CALLBACK_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    typeof payload !== 'object' ||
    payload === null ||
    !('callbackURL' in payload) ||
    !('storedAt' in payload) ||
    typeof payload.callbackURL !== 'string' ||
    typeof payload.storedAt !== 'number'
  ) {
    return null;
  }
  if (Date.now() - payload.storedAt > DESKTOP_AUTH_CALLBACK_TTL_MS) {
    return null;
  }
  return readCallbackParams(payload.callbackURL);
}

/** Remove the stashed callback once the connect flow has consumed it. */
export function clearDesktopAuthCallback(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(DESKTOP_AUTH_CALLBACK_STORAGE_KEY);
  } catch {
    // Best-effort cleanup; ignore storage errors.
  }
}
