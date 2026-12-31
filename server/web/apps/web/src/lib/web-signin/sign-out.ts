'use client';

import { ACCOUNT_API_ROUTES } from '@/lib/account-api-contracts';
import { authClient } from '@/lib/auth-client';
import {
  fetchBackendUrl,
  signOutRequestSignal,
  signOutSameOriginAuthScope,
} from '@/lib/backend-api/base';
import { clientLoggerFor } from '@/lib/client-logger';
import { dropChatDrafts } from '@/lib/remote-control/chat-drafts';
import { clearRemoteControlPairingCode } from '@/lib/remote-control-direct/pairing-handoff-stash';
import { CONFIRMED_SIGN_OUT, UNCONFIRMED_SIGN_OUT } from './signed-out';

export const SIGNED_OUT_LOGIN_URL = `/login?signedOut=${CONFIRMED_SIGN_OUT}`;
export const SIGNED_OUT_UNCONFIRMED_LOGIN_URL = `/login?signedOut=${UNCONFIRMED_SIGN_OUT}`;

export const PENDING_SIGN_OUT_KEY = 'canopy.pending_sign_out';

export const PENDING_SIGN_OUT_TTL_MS = 10 * 60_000;

const logger = clientLoggerFor('web-signin/sign-out');

export function rememberPendingSignOut(): void {
  try {
    window.sessionStorage.setItem(PENDING_SIGN_OUT_KEY, String(Date.now()));
  } catch {}
}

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

let pendingSignOutRetry: AbortController | null = null;

export function startPendingSignOutRetry(): AbortSignal {
  pendingSignOutRetry?.abort();
  pendingSignOutRetry = new AbortController();
  return pendingSignOutRetry.signal;
}

export function clearPendingSignOut(): void {
  pendingSignOutRetry?.abort();
  pendingSignOutRetry = null;
  try {
    window.sessionStorage.removeItem(PENDING_SIGN_OUT_KEY);
  } catch {}
}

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

export async function signOutOnServer(stop?: AbortSignal): Promise<boolean> {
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

export async function signOutLocally(
  navigate: (href: string) => void,
): Promise<void> {
  const confirmed = await signOutOnServer();
  if (!confirmed) {
    logger.warn('Sign-out not confirmed by the server');
    rememberPendingSignOut();
  }

  dropChatDrafts();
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
