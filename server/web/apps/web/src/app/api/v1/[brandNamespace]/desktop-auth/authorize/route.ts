import { NextResponse, type NextRequest } from 'next/server';
import { createHash } from 'node:crypto';
import { v1Route } from '@/lib/observability/api-route';
import { getCurrentSessionUser } from '@/app/api/account/api-keys/_lib';
import {
  isRecord,
  jsonError,
  readOptionalString,
  readRequiredString,
} from '@/app/api/v1/[brandNamespace]/desktop-auth/_lib';
import { requireBrandForRoute } from '@/lib/brand';
import {
  createDesktopOAuthAuthorization,
  DesktopOAuthServiceError,
} from '@/lib/desktop-oauth-service';
import { resolveTrustedClientIp } from '@/lib/client-ip';
import { getRequestOriginFromHeaders } from '@/lib/request-origin';
import { getDesktopAuthCallbackCookieName } from '@/lib/desktop-auth-stash';
import { recordDesktopOAuthRouteDiagnostic } from '@/lib/desktop-oauth-diagnostics';

function authorizeFailureReason(error: unknown): string {
  if (!(error instanceof DesktopOAuthServiceError)) {
    return 'unexpected_error';
  }
  return error.reason;
}

function authorizeCorrelationId(body: unknown): string | null {
  if (!isRecord(body)) return null;
  const state = readRequiredString(body, 'state');
  if (!state || state.length > 512) return null;
  return createHash('sha256').update(state).digest('hex').slice(0, 16);
}

function recordAuthorizeRejection(
  body: unknown,
  reason: string,
  status = 400,
): void {
  const correlationId = authorizeCorrelationId(body);
  recordDesktopOAuthRouteDiagnostic('desktop_oauth_authorize', {
    correlationId,
    ...(correlationId ? { correlationIdTrust: 'client_unverified' } : {}),
    outcome: 'failed',
    reason,
    status,
  });
}

export const POST = v1Route(
  '[brandNamespace]/desktop-auth/authorize',
  async (
    request: NextRequest,
    context: { params: Promise<{ brandNamespace: string }> },
  ): Promise<Response> => {
    const brand = await requireBrandForRoute(request, context.params);
    if (brand instanceof Response) return brand;

    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      recordAuthorizeRejection(
        null,
        authResult.response.status === 401
          ? 'session_unauthorized'
          : 'session_forbidden',
        authResult.response.status,
      );
      return authResult.response;
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      recordAuthorizeRejection(null, 'invalid_json');
      return jsonError(400, 'Request body must be valid JSON');
    }
    if (!isRecord(body)) {
      recordAuthorizeRejection(body, 'invalid_request');
      return jsonError(400, 'Request body must be a JSON object');
    }

    const state = readRequiredString(body, 'state');
    const codeChallenge = readRequiredString(body, 'codeChallenge');
    const codeChallengeMethod = readRequiredString(body, 'codeChallengeMethod');
    const redirectUri = readRequiredString(body, 'redirectUri');
    const clientName = readRequiredString(body, 'clientName');
    if (
      state === null ||
      codeChallenge === null ||
      codeChallengeMethod === null ||
      redirectUri === null ||
      clientName === null
    ) {
      recordAuthorizeRejection(body, 'invalid_request');
      return jsonError(400, 'Invalid desktop authorization request');
    }
    if (codeChallengeMethod !== 'S256') {
      recordAuthorizeRejection(body, 'unsupported_code_challenge_method');
      return jsonError(400, 'Invalid desktop authorization request');
    }

    // A presented guest-link ticket makes this sign-in a guest→real merge. Pass
    // the raw ticket to the service, which consumes it AFTER validation and
    // atomically with the OAuth code row, so a validation failure never burns the
    // single-use ticket. An expired/invalid/missing ticket fails open (no merge).
    const guestLinkTicket = readOptionalString(body, 'guestLinkTicket');
    const correlationId = authorizeCorrelationId(body);

    try {
      const result = await createDesktopOAuthAuthorization({
        userId: authResult.user.id,
        state,
        codeChallenge,
        codeChallengeMethod,
        redirectUri,
        clientName,
        clientDeviceId: readOptionalString(body, 'clientDeviceId'),
        clientVersion: readOptionalString(body, 'clientVersion'),
        clientHostname: readOptionalString(body, 'clientHostname'),
        createdIp: resolveTrustedClientIp(request),
        userAgent: request.headers.get('user-agent'),
        guestLinkTicket,
      });
      const response = NextResponse.json(result);
      const cookieName = getDesktopAuthCallbackCookieName(state);
      if (cookieName) {
        response.cookies.set(cookieName, '', {
          httpOnly: true,
          maxAge: 0,
          path: '/desktop-auth',
          sameSite: 'lax',
          secure: getRequestOriginFromHeaders(request).protocol === 'https:',
        });
      }
      recordDesktopOAuthRouteDiagnostic('desktop_oauth_authorize', {
        correlationId,
        ...(correlationId ? { correlationIdTrust: 'client_unverified' } : {}),
        outcome: 'success',
      });
      return response;
    } catch (error) {
      recordDesktopOAuthRouteDiagnostic('desktop_oauth_authorize', {
        correlationId,
        ...(correlationId ? { correlationIdTrust: 'client_unverified' } : {}),
        outcome: 'failed',
        reason: authorizeFailureReason(error),
        status: error instanceof DesktopOAuthServiceError ? error.status : null,
      });
      if (error instanceof DesktopOAuthServiceError) {
        return jsonError(error.status, error.message);
      }
      throw error;
    }
  },
);
