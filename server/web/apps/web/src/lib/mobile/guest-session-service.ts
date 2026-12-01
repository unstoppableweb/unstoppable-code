import { auth } from '@/lib/auth';
import { isSignUpClosed } from '@/lib/auth/sign-up-policy';
import {
  normalizeClientDeviceId,
  verifyGuestMintChallenge,
} from '@/lib/browser-guest-mint';
import { CLIENT_IP_HEADER } from '@/lib/client-ip';
import { consumeGuestAuthRateLimit } from '@/lib/desktop-auth/guest-rate-limit';
import { isBrowserGuestsEnabledForAnonymous } from '@/lib/feature-flags/browser-guests';
import { isMobileGuestsEnabledForAnonymous } from '@/lib/feature-flags/mobile-guests';

// no-store on every response: the mint body carries a reusable bearer token,
// and availability must follow the kill switch without a cached answer.
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

/** What Better Auth records on the guest session; nothing else is forwarded. */
const FORWARDED_MINT_HEADERS = [
  'user-agent',
  CLIENT_IP_HEADER,
  'x-forwarded-for',
] as const;

function jsonError(
  status: number,
  error: string,
  headers: HeadersInit = {},
): Response {
  return Response.json(
    { error },
    { status, headers: { ...NO_STORE_HEADERS, ...headers } },
  );
}

function readClientDeviceId(body: unknown): string | null {
  if (
    typeof body !== 'object' ||
    body === null ||
    !('clientDeviceId' in body)
  ) {
    return null;
  }
  const raw = body.clientDeviceId;
  return typeof raw === 'string' ? normalizeClientDeviceId(raw) : null;
}

/**
 * Mobile guests require the browser-guest flag as well as their own. Anonymous
 * sessions reach cloud mutations (`cloudSurfaceRefusal` in
 * `lib/observability/api-route.ts`), which stay closed behind
 * `canopy-web-browser-guests` until REG-2780; the mobile flag only narrows
 * that, never opens it.
 */
async function isMintOpen(): Promise<boolean> {
  const [browser, mobile] = await Promise.all([
    isBrowserGuestsEnabledForAnonymous(),
    isMobileGuestsEnabledForAnonymous(),
  ]);
  return browser && mobile;
}

/**
 * The native app sends JSON with no `Origin`. Requiring both keeps web pages
 * from minting through their visitors' browsers: a cross-site JSON POST needs
 * a CORS preflight this route never grants, and a "simple" text/plain POST,
 * which skips the preflight, is refused here.
 */
function isNativeAppRequest(request: Request): boolean {
  const contentType = request.headers.get('content-type') ?? '';
  return (
    contentType.split(';', 1)[0]?.trim().toLowerCase() === 'application/json' &&
    !request.headers.has('origin')
  );
}

function mintHeaders(request: Request): Headers {
  const headers = new Headers();
  for (const name of FORWARDED_MINT_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

/** Whether the sign-in screen may offer "Continue as guest". */
export async function resolveMobileGuestAvailability(): Promise<Response> {
  return Response.json(
    { enabled: !isSignUpClosed() && (await isMintOpen()) },
    { headers: NO_STORE_HEADERS },
  );
}

/**
 * Mints a guest bearer session for the mobile app (CAN-2872): a Better Auth
 * anonymous user, the same kind the browser mint creates, returned as a bearer
 * token because the catch-all strips `set-auth-token` from every response.
 * Each mint creates a new guest, as in the browser. Sign-in later merges the
 * guest into the real account at `exchangeMobileOAuthCode`.
 *
 * The device id only keys the shared guest rate limiter. It is deliberately
 * not bound in `GuestDevice`: the desktop mint resolves that table as identity,
 * and a caller-chosen mobile id must never re-point a desktop's guest.
 *
 * Gates, in the browser mint's order (`guardBrowserGuestMint`):
 *
 *  1. Both guest flags (see {@link isMintOpen}). Off means 404.
 *     Closed sign-up (CAN-7959) then means 403.
 *  2. A native-app request (see {@link isNativeAppRequest}).
 *  3. Any live session on the request, guest or real. Minting would strand it.
 *  4. Device-id validation, before the limiter so a malformed request allocates
 *     no bucket.
 *  5. The guest limiter shared with the desktop and browser mints.
 *  6. The bot-challenge seam.
 */
export async function resolveMobileGuestSessionMint(
  request: Request,
): Promise<Response> {
  if (!(await isMintOpen())) {
    return jsonError(404, 'Not found');
  }

  if (isSignUpClosed()) {
    return jsonError(403, 'Sign-up is closed');
  }

  if (!isNativeAppRequest(request)) {
    return jsonError(403, 'Guest sessions start from the app');
  }

  const authorization = request.headers.get('authorization');
  if (authorization) {
    const existing = await auth.api.getSession({
      headers: new Headers({ authorization }),
    });
    if (existing) {
      return jsonError(400, 'Already signed in');
    }
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError(400, 'Request body must be valid JSON');
  }
  const clientDeviceId = readClientDeviceId(body);
  if (!clientDeviceId) {
    return jsonError(400, 'A valid device id is required');
  }

  const rateLimit = consumeGuestAuthRateLimit(request, clientDeviceId);
  if (rateLimit.limited) {
    return jsonError(429, 'Too many requests', {
      'Retry-After': String(rateLimit.retryAfterSeconds),
    });
  }

  if (!(await verifyGuestMintChallenge(request))) {
    return jsonError(403, 'Challenge verification failed');
  }

  const minted = await auth.api.signInAnonymous({
    headers: mintHeaders(request),
  });
  return Response.json({ token: minted.token }, { headers: NO_STORE_HEADERS });
}
