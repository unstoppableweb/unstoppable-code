'use client';

import { ACCOUNT_API_ROUTES } from '@/lib/account-api-contracts';
import { authClient } from '@/lib/auth-client';
import {
  fetchBackendUrl,
  signOutRequestSignal,
  signOutSameOriginAuthScope,
} from '@/lib/backend-api/base';
import { clientLoggerFor } from '@/lib/client-logger';
import { clearRemoteControlPairingCode } from '@/lib/remote-control-direct/pairing-handoff-stash';
import { CONFIRMED_SIGN_OUT, UNCONFIRMED_SIGN_OUT } from './signed-out';

export const SIGNED_OUT_LOGIN_URL = `/login?signedOut=${CONFIRMED_SIGN_OUT}`;
/**
 * Where a sign-out lands when the server didn't confirm it in time: the login
 * page finishes it on the server and never sends the user back in (CAN-6370).
 */
export const SIGNED_OUT_UNCONFIRMED_LOGIN_URL = `/login?signedOut=${UNCONFIRMED_SIGN_OUT}`;

/**
 * Namespaced `sessionStorage` key marking a sign-out this tab started and the
 * server hasn't confirmed. Only a tab holding it finishes the sign-out on the
 * login page, so a pasted or bookmarked unconfirmed landing signs no one out.
 *
 * It isn't bound to the session it should end: the client holds no session
 * identity, and reading one beside a sign-out races the session cookie cache.
 * Instead every sign-in this tab starts clears it, and it expires after
 * {@link PENDING_SIGN_OUT_TTL_MS}, so it can't end a later session for long.
 */
export const PENDING_SIGN_OUT_KEY = 'canopy.pending_sign_out';

/** How long a reload of the login page may still finish the sign-out. */
export const PENDING_SIGN_OUT_TTL_MS = 10 * 60_000;

const logger = clientLoggerFor('web-signin/sign-out');

/** Records that this tab owes the server a sign-out. Never throws. */
export function rememberPendingSignOut(): void {
  try {
    window.sessionStorage.setItem(PENDING_SIGN_OUT_KEY, String(Date.now()));
  } catch {
    // Without storage the login page can't finish it; the session still
    // expires on the server.
  }
}

/** Whether this tab still owes the server a sign-out. Never throws. */
export function hasPendingSignOut(): boolean {
  let storedAt: number;
  try {
    storedAt = Number(window.sessionStorage.getItem(PENDING_SIGN_OUT_KEY));
  } catch {
    return false;
  }
  const age = Date.now() - storedAt;
  if (storedAt > 0 && age >= 0 && age < PENDING_SIGN_OUT_TTL_MS) return true;
  clearPendingSignOut();
  return false;
}

/** The running retry of this tab's pending sign-out, if any. */
let pendingSignOutRetry: AbortController | null = null;

/**
 * Starts a retry of this tab's pending sign-out. The returned signal aborts
 * when the pending sign-out is cleared, for example by a new sign-in.
 */
export function startPendingSignOutRetry(): AbortSignal {
  pendingSignOutRetry?.abort();
  pendingSignOutRetry = new AbortController();
  return pendingSignOutRetry.signal;
}

/**
 * Drops this tab's pending sign-out, once the server confirmed it or the user
 * moved on to signing in, and stops a retry still running so its later
 * requests can't carry a new session's cookies. Never throws.
 */
export function clearPendingSignOut(): void {
  pendingSignOutRetry?.abort();
  pendingSignOutRetry = null;
  try {
    window.sessionStorage.removeItem(PENDING_SIGN_OUT_KEY);
  } catch {
    // Nothing stored, or nothing to clear.
  }
}

/** Sign out on the backend base the browser uses. Never throws. */
async function signOutBackendBase(stop?: AbortSignal): Promise<boolean> {
  try {
    const result = await authClient.signOut({
      fetchOptions: { signal: signOutRequestSignal(stop) },
    });
    return !result.error;
  } catch {
    return false;
  }
}

/**
 * Sign out on the server, every request bounded by
 * `SIGN_OUT_REQUEST_TIMEOUT_MS`. True when the server confirmed it. Never
 * throws.
 *
 * On the cross-origin `/agent` prefix the browser holds two sessions: the
 * gateway's and the brand host's host-only one. Both are signed out, gateway
 * first, and the brand-host cleanup runs even when the gateway call fails.
 * Better Auth answers `/sign-out` with 200 even without a cookie, so gateway
 * success proves nothing about the host-only session: a brand-host failure
 * is never a confirmed sign-out. The brand-host sign-out also expires the
 * parent-domain scope (for brand hosts under that domain), so a gateway-only
 * failure is just logged. Every step is idempotent, so it is safe to repeat.
 *
 * When `stop` aborts, the result is false: requests still in flight are
 * cancelled, so their responses can't expire cookies a new sign-in set, and
 * the brand-host step, which could carry that new session, never starts.
 */
export async function signOutOnServer(stop?: AbortSignal): Promise<boolean> {
  // Expiring the two-factor proof needs no session, so it runs beside the
  // sign-out rather than spending the sign-out's time first.
  const [, backendSignedOut] = await Promise.all([
    fetchBackendUrl(ACCOUNT_API_ROUTES.twoFactorSession, {
      method: 'DELETE',
      signal: signOutRequestSignal(stop),
    }).catch(() => undefined),
    signOutBackendBase(stop),
  ]);
  if (stop?.aborted) return false;
  const sameOrigin = await signOutSameOriginAuthScope(stop);

  if (sameOrigin === 'not-needed') return backendSignedOut;
  if (sameOrigin === 'failed') {
    logger.warn('Brand-host sign-out failed', {
      gatewaySignedOut: backendSignedOut,
    });
    return false;
  }
  if (!backendSignedOut) {
    logger.warn('Partial sign-out', {
      gatewaySignedOut: false,
      brandHostSignedOut: true,
    });
  }
  return true;
}

/**
 * Sign out of Canopy without touching the central SSO session. Always ends
 * signed out on this page: whatever the server answers, local account state
 * clears and the user lands on the login page. When the server didn't confirm
 * in time, that page finishes the sign-out instead of showing the user an
 * error on a page whose session may already be gone.
 */
export async function signOutLocally(
  navigate: (href: string) => void,
): Promise<void> {
  const confirmed = await signOutOnServer();
  if (!confirmed) {
    logger.warn('Sign-out not confirmed by the server');
    rememberPendingSignOut();
  }

  // A scanned pairing link must not outlive the account that opened it, and
  // this page leaves the account's direct Remote Control connection: pending
  // calls reject and its computers' state clears (CAN-5985). The direct
  // module is loaded on demand so pages that never connect don't ship it; a
  // page that connected already holds it, so the import resolves at once.
  clearRemoteControlPairingCode();
  await import('@/lib/remote-control-direct/connect-direct')
    .then(({ detachDirectRemoteControl }) => detachDirectRemoteControl())
    .catch((error: unknown) => {
      logger.warn('Direct Remote control detach failed', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    });
  navigate(confirmed ? SIGNED_OUT_LOGIN_URL : SIGNED_OUT_UNCONFIRMED_LOGIN_URL);
}
