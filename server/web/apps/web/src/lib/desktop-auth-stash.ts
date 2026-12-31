import {
  parseDesktopAuthParams,
  type RawDesktopAuthParams,
} from '@/lib/desktop-auth-params';
import { validateLoopbackRedirectUri } from '@/lib/desktop-loopback-redirect';
import { isSafeReturnPath } from '@/lib/safe-return-path';

const DESKTOP_AUTH_PATH = '/desktop-auth';
export const DESKTOP_AUTH_RECOVERY_PATH = `${DESKTOP_AUTH_PATH}/recovery`;

export const DESKTOP_AUTH_CALLBACK_STORAGE_KEY = 'canopy.desktop_auth_callback';

export const DESKTOP_AUTH_CALLBACK_COOKIE_PREFIX =
  'canopy.desktop_auth_continuation.';

export const DESKTOP_AUTH_CALLBACK_TTL_MS = 15 * 60_000;
export const DESKTOP_AUTH_CALLBACK_COOKIE_MAX_AGE_SECONDS =
  DESKTOP_AUTH_CALLBACK_TTL_MS / 1000;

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

export function isDesktopAuthCallback(callbackURL: string): boolean {
  if (!isSafeReturnPath(callbackURL)) return false;
  return (
    new URL(callbackURL, 'http://localhost').pathname === DESKTOP_AUTH_PATH
  );
}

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
  } catch {}
}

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

export function clearDesktopAuthCallback(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(DESKTOP_AUTH_CALLBACK_STORAGE_KEY);
  } catch {}
}
