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

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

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

async function isMintOpen(): Promise<boolean> {
  const [browser, mobile] = await Promise.all([
    isBrowserGuestsEnabledForAnonymous(),
    isMobileGuestsEnabledForAnonymous(),
  ]);
  return browser && mobile;
}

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

export async function resolveMobileGuestAvailability(): Promise<Response> {
  return Response.json(
    { enabled: !isSignUpClosed() && (await isMintOpen()) },
    { headers: NO_STORE_HEADERS },
  );
}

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
