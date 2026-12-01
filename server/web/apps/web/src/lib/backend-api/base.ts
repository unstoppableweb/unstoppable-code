import { ACCOUNT_API_ROUTES } from '@/lib/account-api-contracts';
import { safeFetch } from '@/lib/remote-control/safe-fetch';
import { LOCAL_BACKEND_API_BASE, resolveBackendApiBase } from './config';

/**
 * Global set by the inline script in `app/layout.tsx` before the client bundle
 * executes.
 *
 * The inline script is load-bearing rather than belt-and-braces:
 * `lib/auth-client.ts` calls `createAuthClient(...)` at module scope, so a
 * React-context-only transport would resolve after the auth client has already
 * been constructed against the wrong origin.
 */
export const BACKEND_API_BASE_GLOBAL = '__CANOPY_BACKEND_API_BASE__';

declare global {
  var __CANOPY_BACKEND_API_BASE__: string | undefined;
}

/**
 * Resolved backend base — the configured split-deployment prefix, else `/api`.
 *
 * On the server this reads the runtime environment directly. In the browser it
 * reads the value the inline script published, falling back to `/api` so a
 * missing script degrades to today's same-origin behavior instead of throwing.
 */
export function backendApiBase(): string {
  if (typeof window === 'undefined') return resolveBackendApiBase();
  const injected = globalThis.__CANOPY_BACKEND_API_BASE__;
  return typeof injected === 'string' && injected
    ? injected
    : LOCAL_BACKEND_API_BASE;
}

/**
 * Compose a backend URL from a path *after* `/api`.
 *
 * `fetch('/api/cloud/chats/x')` becomes `backendApiUrl('/cloud/chats/x')`, so
 * the `/api` segment exists in exactly one place. Use this for the consumers
 * that cannot go through {@link fetchBackendUrl} — `EventSource`,
 * `navigator.sendBeacon`, anchor `href`, and streaming readers that need
 * `response.body` rather than a parsed payload.
 */
export function backendApiUrl(path: string): string {
  const base = backendApiBase();
  if (!path) return base;
  return path.startsWith('/') ? `${base}${path}` : `${base}/${path}`;
}

/**
 * The one sanctioned way for browser code to call the backend.
 *
 * Callers pass the path *after* `/api`. Credentials are always included (the
 * caller may override) because canopy has no CDN in front of its API and nearly
 * every route is authenticated — an opt-in default just produces "works in dev,
 * 401s in staging" bugs.
 *
 * Delegates to `safeFetch` so the CAN-1234 `Illegal invocation` guard still
 * applies when the reference is stored as an instance property.
 *
 * NOTE: any custom request header added here or by a caller must also be listed
 * in `BACKEND_API_CORS_ALLOW_HEADERS` (`lib/backend-api/cors.ts`). Browsers
 * reject the preflight before a route handler can explain the omission.
 */
export function fetchBackendUrl(
  path: string,
  init?: RequestInit,
): Promise<Response> {
  return safeFetch(backendApiUrl(path), {
    credentials: 'include',
    ...init,
  });
}

/** Upper bound on each sign-out request so a hung call cannot strand the user. */
export const SIGN_OUT_REQUEST_TIMEOUT_MS = 5_000;

/**
 * A fresh per-request abort signal bounded by {@link SIGN_OUT_REQUEST_TIMEOUT_MS}
 * that also aborts with `stop`, so a stopped sign-out cancels its requests
 * still in flight and their responses can't expire cookies set since.
 * Unbounded on browsers without `AbortSignal.timeout` rather than throwing,
 * because a missing timeout must never stop the user from signing out.
 */
export function signOutRequestSignal(
  stop?: AbortSignal,
): AbortSignal | undefined {
  const timeout =
    typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(SIGN_OUT_REQUEST_TIMEOUT_MS)
      : undefined;
  if (!stop || !timeout) return stop ?? timeout;
  if (typeof AbortSignal.any === 'function')
    return AbortSignal.any([stop, timeout]);
  const either = new AbortController();
  for (const signal of [stop, timeout])
    signal.addEventListener('abort', () => either.abort(signal.reason), {
      once: true,
    });
  return either.signal;
}

/**
 * Outcome of {@link signOutSameOriginAuthScope}: `not-needed` on the
 * same-origin `/api` base, where the primary sign-out already is the brand-host
 * sign-out.
 */
export type SameOriginSignOutResult = 'not-needed' | 'signed-out' | 'failed';

/**
 * Also sign out on the same-origin `/api` while the browser uses a
 * cross-origin prefix. The gateway sign-out expires only cookies the browser
 * sends to the API host, so it cannot reach the brand host's host-only session
 * and two-factor proof cookies. The proof cookie is cleared beside the session
 * sign-out, as in the primary sign-out: expiring it needs no session, and its
 * failure is not fatal because the session cookie, not the proof, is what
 * authenticates. `stop` cancels both requests, as in
 * {@link signOutRequestSignal}. Never throws.
 */
export async function signOutSameOriginAuthScope(
  stop?: AbortSignal,
): Promise<SameOriginSignOutResult> {
  if (backendApiBase() === LOCAL_BACKEND_API_BASE) return 'not-needed';
  const [, signedOut] = await Promise.all([
    safeFetch(
      `${LOCAL_BACKEND_API_BASE}${ACCOUNT_API_ROUTES.twoFactorSession}`,
      {
        method: 'DELETE',
        credentials: 'include',
        signal: signOutRequestSignal(stop),
      },
    ).catch(() => undefined),
    safeFetch(`${LOCAL_BACKEND_API_BASE}/auth/sign-out`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: signOutRequestSignal(stop),
    }).then(
      (res) => res.ok,
      () => false,
    ),
  ]);
  return signedOut ? 'signed-out' : 'failed';
}
