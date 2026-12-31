import { ACCOUNT_API_ROUTES } from '@/lib/account-api-contracts';
import { safeFetch } from '@/lib/remote-control/safe-fetch';
import { LOCAL_BACKEND_API_BASE, resolveBackendApiBase } from './config';

export const BACKEND_API_BASE_GLOBAL = '__CANOPY_BACKEND_API_BASE__';

declare global {
  var __CANOPY_BACKEND_API_BASE__: string | undefined;
}

export function backendApiBase(): string {
  if (typeof window === 'undefined') return resolveBackendApiBase();
  const injected = globalThis.__CANOPY_BACKEND_API_BASE__;
  return typeof injected === 'string' && injected
    ? injected
    : LOCAL_BACKEND_API_BASE;
}

export function backendApiUrl(path: string): string {
  const base = backendApiBase();
  if (!path) return base;
  return path.startsWith('/') ? `${base}${path}` : `${base}/${path}`;
}

export function fetchBackendUrl(
  path: string,
  init?: RequestInit,
): Promise<Response> {
  return safeFetch(backendApiUrl(path), {
    credentials: 'include',
    ...init,
  });
}

export const SIGN_OUT_REQUEST_TIMEOUT_MS = 5_000;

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

export type SameOriginSignOutResult = 'not-needed' | 'signed-out' | 'failed';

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
