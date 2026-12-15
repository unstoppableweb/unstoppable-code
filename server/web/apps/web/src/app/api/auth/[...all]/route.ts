import { deniedEmailAuthPath } from '@/lib/auth/email-auth-policy';
import { toNextJsHandler } from 'better-auth/next-js';
import {
  absoluteFrontendAuthCallback,
  AUTH_GATE_ERRORS,
  OAUTH_ERROR_CALLBACK_URL,
} from '@/lib/account-api-contracts';
import {
  getFreshSessionUser,
  hasSatisfiedTwoFactorGate,
  sessionBelongsToServiceAccount,
} from '@/lib/account/auth-gate-service';
import { agentAuth, auth } from '@/lib/auth';
import {
  bindBrowserGuestDevice,
  guardBrowserGuestMint,
  isBrowserGuestMintRequest,
} from '@/lib/browser-guest-mint';
import { isServiceAccountEmail } from '@/lib/admin/service-accounts-service';
import { isEmailPasswordAuthEnabledForAnonymous } from '@/lib/feature-flags/email-password-auth';
import { resolveMobileProviderErrorCallback } from '@/lib/mobile/oauth-service';
import { resolveWebProviderErrorCallback } from '@/lib/web-signin/provider-error-callback';
import { resolveDesktopProviderErrorCallback } from '@/lib/desktop-auth/flow-service';
import { toBackendAuthPublicRequest } from '@/lib/backend-api/auth';
import { isBackendApiGatewayIngress } from '@/lib/backend-api/config';
import { getOAuthTokenStorageMode } from '@/lib/oauth-token-storage-mode';
import { authRoute } from '@/lib/observability/api-route';

const authHandlers = toNextJsHandler(auth);
const gatewayAuth = agentAuth?.options.basePath
  ? {
      handlers: toNextJsHandler(agentAuth),
      basePath: agentAuth.options.basePath,
    }
  : null;

// API-gateway traffic goes to the `/agent/auth` instance under its own public
// path; everything else to the default instance exactly as before. The
// route-local guards above the handoff all read the internal `/api/auth` URL.
function handleWithBetterAuth(
  method: 'GET' | 'POST',
  request: Request,
): Promise<Response> {
  if (gatewayAuth && isBackendApiGatewayIngress(request.headers)) {
    return gatewayAuth.handlers[method](
      toBackendAuthPublicRequest(request, gatewayAuth.basePath),
    );
  }
  return authHandlers[method](toBackendAuthPublicRequest(request));
}

const TWO_FACTOR_MANAGEMENT_PATHS = new Set([
  '/api/auth/two-factor/enable',
  '/api/auth/two-factor/disable',
  '/api/auth/two-factor/generate-backup-codes',
  '/api/auth/two-factor/get-totp-uri',
]);

const POST_WITHOUT_COMPLETED_TWO_FACTOR = new Set([
  '/api/auth/sign-out',
  '/api/auth/request-password-reset',
  '/api/auth/reset-password',
  '/api/auth/send-verification-email',
  '/api/auth/verify-email',
  '/api/auth/email-otp/verify-email',
  '/api/auth/email-otp/request-password-reset',
  '/api/auth/email-otp/reset-password',
  '/api/auth/two-factor/send-otp',
  '/api/auth/two-factor/verify-backup-code',
  '/api/auth/two-factor/verify-otp',
  '/api/auth/two-factor/verify-totp',
]);

const POST_PREFIXES_WITHOUT_COMPLETED_TWO_FACTOR = [
  '/api/auth/callback/',
  '/api/auth/forget-password/',
  '/api/auth/oauth2/callback/',
  '/api/auth/reset-password/',
  '/api/auth/sign-in/',
  '/api/auth/sign-up/',
];

const EMAIL_PASSWORD_AUTH_POST_PATHS = new Set([
  '/api/auth/request-password-reset',
  '/api/auth/reset-password',
  '/api/auth/sign-in/email',
  '/api/auth/sign-up/email',
  '/api/auth/email-otp/verify-email',
  '/api/auth/email-otp/request-password-reset',
  '/api/auth/email-otp/reset-password',
]);

const EMAIL_PASSWORD_AUTH_POST_PREFIXES = [
  '/api/auth/forget-password/',
  '/api/auth/reset-password/',
];

const SERVICE_ACCOUNT_CREDENTIAL_PATHS = new Set([
  '/api/auth/sign-in/email',
  '/api/auth/sign-up/email',
]);

const GENERIC_OAUTH_CALLBACK_PREFIX = '/api/auth/oauth2/callback/';

function rejectUnsafeEncryptedTokenEndpoint(request: Request): Response | null {
  if (getOAuthTokenStorageMode() !== 'encrypted') return null;

  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(request.url).pathname).replace(
      /\/+$/,
      '',
    );
  } catch {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  // Apply before either HTTP handler, including gateway aliases. Server-side
  // auth.api.getAccessToken still owns refresh; account removal uses Canopy's
  // fenced auth-sources service. Legacy deployments retain their old behavior.
  if (
    pathname.endsWith('/get-access-token') ||
    pathname.endsWith('/refresh-token') ||
    pathname.endsWith('/unlink-account')
  ) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  return null;
}

function resolveWebOAuthErrorCallback(requestUrl: URL): string {
  try {
    return absoluteFrontendAuthCallback(
      OAUTH_ERROR_CALLBACK_URL,
      process.env.BETTER_AUTH_URL ?? requestUrl.origin,
    );
  } catch {
    return absoluteFrontendAuthCallback(
      OAUTH_ERROR_CALLBACK_URL,
      requestUrl.origin,
    );
  }
}

function stripAuthTokenHeader(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.delete('set-auth-token');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function redirectProviderAuthorizationError(
  request: Request,
): Promise<Response | null> {
  const requestUrl = new URL(request.url);
  if (
    !requestUrl.pathname.startsWith(GENERIC_OAUTH_CALLBACK_PREFIX) ||
    !requestUrl.searchParams.has('error')
  ) {
    return null;
  }

  // Better Auth copies the provider's `error_description` into the error
  // redirect. Intercept the IdP-registered generic-OAuth callback so
  // provider-controlled error text never reaches Better Auth's error page. A
  // Mobile and automatic web flows recover their validated callback from the
  // database-backed state. Unknown providers and invalid state retain the
  // generic sanitized fallback.
  const mobileErrorCallback =
    await resolveMobileProviderErrorCallback(requestUrl);
  const desktopErrorCallback = mobileErrorCallback
    ? null
    : await resolveDesktopProviderErrorCallback(requestUrl);
  const webErrorCallback =
    mobileErrorCallback || desktopErrorCallback
      ? null
      : await resolveWebProviderErrorCallback(requestUrl);
  return new Response(null, {
    status: 302,
    headers: {
      location:
        mobileErrorCallback?.toString() ??
        desktopErrorCallback ??
        webErrorCallback ??
        resolveWebOAuthErrorCallback(requestUrl),
    },
  });
}

function bypassesCompletedTwoFactorGate(pathname: string): boolean {
  return (
    POST_WITHOUT_COMPLETED_TWO_FACTOR.has(pathname) ||
    POST_PREFIXES_WITHOUT_COMPLETED_TWO_FACTOR.some((prefix) =>
      pathname.startsWith(prefix),
    )
  );
}

async function requireCompletedTwoFactorForPost(
  request: Request,
): Promise<Response | null> {
  if (request.method !== 'POST') {
    return null;
  }

  const pathname = new URL(request.url).pathname;
  if (bypassesCompletedTwoFactorGate(pathname)) {
    return null;
  }

  // disableCookieCache so a 2FA-management POST resolves against a live DB row
  // rather than the ~5-minute session cookie cache. This gate is reachable via
  // bearer (mobile) now that bearer() is enabled globally, and the other
  // freshness-sensitive checkpoints already read the live session.
  const user = await getFreshSessionUser(request, { disableCookieCache: true });
  if (!user) {
    // `getFreshSessionUser` returns null both when there is no session and
    // when the session belongs to a service account (a browser cookie minted
    // before the account was classified as API-only). Distinguish the two on
    // this cold path so a stale service-account session is rejected before
    // Better Auth can perform any authenticated mutation (profile/password
    // changes, account linking/unlinking, or two-factor management), while the
    // common authenticated-human path resolves the session only once.
    const session = await auth.api.getSession({
      headers: request.headers,
      query: { disableCookieCache: true },
    });
    if (session && (await sessionBelongsToServiceAccount(session))) {
      return Response.json(
        { error: AUTH_GATE_ERRORS.unauthorized },
        { status: 401 },
      );
    }

    if (!TWO_FACTOR_MANAGEMENT_PATHS.has(pathname)) {
      return null;
    }

    return Response.json(
      { error: AUTH_GATE_ERRORS.unauthorized },
      { status: 401 },
    );
  }

  if (!hasSatisfiedTwoFactorGate({ requestOrHeaders: request, user })) {
    return Response.json(
      { error: AUTH_GATE_ERRORS.twoFactorRequired },
      { status: 403 },
    );
  }

  return null;
}

function isEmailPasswordAuthPostPath(pathname: string): boolean {
  return (
    EMAIL_PASSWORD_AUTH_POST_PATHS.has(pathname) ||
    EMAIL_PASSWORD_AUTH_POST_PREFIXES.some((prefix) =>
      pathname.startsWith(prefix),
    )
  );
}

async function rejectDisabledEmailPasswordAuthPost(
  request: Request,
): Promise<Response | null> {
  if (request.method !== 'POST') {
    return null;
  }

  if (!isEmailPasswordAuthPostPath(new URL(request.url).pathname)) {
    return null;
  }

  if (await isEmailPasswordAuthEnabledForAnonymous()) {
    return null;
  }

  return Response.json({ error: 'Not found' }, { status: 404 });
}

async function rejectServiceAccountCredentialPost(
  request: Request,
): Promise<Response | null> {
  if (
    request.method !== 'POST' ||
    !SERVICE_ACCOUNT_CREDENTIAL_PATHS.has(new URL(request.url).pathname)
  ) {
    return null;
  }

  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    return null;
  }

  if (
    typeof body !== 'object' ||
    body === null ||
    !('email' in body) ||
    typeof body.email !== 'string' ||
    !isServiceAccountEmail(body.email)
  ) {
    return null;
  }

  return Response.json(
    { error: 'Service accounts cannot log in' },
    { status: 403 },
  );
}

async function rejectPublicAppleSocialSignIn(
  request: Request,
): Promise<Response | null> {
  if (
    request.method !== 'POST' ||
    new URL(request.url).pathname !== '/api/auth/sign-in/social'
  ) {
    return null;
  }

  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    // Let Better Auth return its normal validation response for malformed
    // requests instead of changing the catch-all route's error contract.
    return null;
  }

  if (
    typeof body !== 'object' ||
    body === null ||
    !('provider' in body) ||
    body.provider !== 'apple'
  ) {
    return null;
  }

  // Apple is registered only so the dedicated mobile-native resolver can
  // verify identity tokens through auth.api.signInSocial. Exposing the same
  // provider through Better Auth's public catch-all would bypass that route's
  // rate limit, PKCE exchange, and two-factor gate.
  return Response.json({ error: 'Not found' }, { status: 404 });
}

function rejectDeniedEmailEndpoint(request: Request): Response | null {
  let path: string;
  try {
    path = decodeURIComponent(new URL(request.url).pathname)
      .replace(/\/+$/, '')
      .replace(/^\/api\/auth/, '');
  } catch {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  return deniedEmailAuthPath(path)
    ? Response.json({ error: 'Not found' }, { status: 404 })
    : null;
}

export const GET = authRoute('[...all]', async (request) => {
  const denied = rejectDeniedEmailEndpoint(request);
  if (denied) return denied;
  const unsafeTokenEndpointResponse =
    rejectUnsafeEncryptedTokenEndpoint(request);
  if (unsafeTokenEndpointResponse) return unsafeTokenEndpointResponse;

  const providerErrorResponse =
    await redirectProviderAuthorizationError(request);
  if (providerErrorResponse) {
    return providerErrorResponse;
  }

  const session = await auth.api.getSession({
    headers: request.headers,
    query: { disableCookieCache: true },
  });
  if (session && (await sessionBelongsToServiceAccount(session))) {
    if (new URL(request.url).pathname === '/api/auth/get-session') {
      return Response.json(null);
    }
    return Response.json(
      { error: AUTH_GATE_ERRORS.unauthorized },
      { status: 401 },
    );
  }
  return stripAuthTokenHeader(await handleWithBetterAuth('GET', request));
});

export const POST = authRoute('[...all]', async (request) => {
  const denied = rejectDeniedEmailEndpoint(request);
  if (denied) return denied;
  const unsafeTokenEndpointResponse =
    rejectUnsafeEncryptedTokenEndpoint(request);
  if (unsafeTokenEndpointResponse) return unsafeTokenEndpointResponse;

  const disabledAppleResponse = await rejectPublicAppleSocialSignIn(request);
  if (disabledAppleResponse) {
    return disabledAppleResponse;
  }

  const serviceAccountCredentialResponse =
    await rejectServiceAccountCredentialPost(request);
  if (serviceAccountCredentialResponse) {
    return serviceAccountCredentialResponse;
  }

  const disabledEmailPasswordResponse =
    await rejectDisabledEmailPasswordAuthPost(request);
  if (disabledEmailPasswordResponse) {
    return disabledEmailPasswordResponse;
  }

  const gateResponse = await requireCompletedTwoFactorForPost(request);
  if (gateResponse) {
    return gateResponse;
  }

  // Browser guest mint. Runs LAST so the gates above stay authoritative for
  // every Better Auth path (none of them currently match `/sign-in/anonymous`,
  // and the ordering means none of them can be bypassed by a future one that
  // does). `bindBrowserGuestDevice` reads the minted user id from a clone of
  // the response — `stripAuthTokenHeader` re-wraps the original body stream,
  // which can only be consumed once.
  if (isBrowserGuestMintRequest(request)) {
    const guestGate = await guardBrowserGuestMint(request);
    if (!guestGate.ok) {
      return guestGate.response;
    }
    const mintResponse = await handleWithBetterAuth('POST', request);
    await bindBrowserGuestDevice(mintResponse, guestGate.clientDeviceId);
    return stripAuthTokenHeader(mintResponse);
  }

  return stripAuthTokenHeader(await handleWithBetterAuth('POST', request));
});
