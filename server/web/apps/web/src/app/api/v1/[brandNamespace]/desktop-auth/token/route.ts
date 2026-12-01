import { v1Route } from '@/lib/observability/api-route';
import {
  isRecord,
  jsonError,
  readOptionalString,
  readRequiredString,
} from '@/app/api/v1/[brandNamespace]/desktop-auth/_lib';
import { requireBrandForRoute } from '@/lib/brand';
import {
  DesktopOAuthServiceError,
  exchangeDesktopOAuthCode,
} from '@/lib/desktop-oauth-service';
import { resolveTrustedClientIp } from '@/lib/client-ip';
import { recordDesktopOAuthRouteDiagnostic } from '@/lib/desktop-oauth-diagnostics';

function tokenCorrelationId(body: unknown): string | null {
  if (!isRecord(body)) return null;
  const requested = readOptionalString(body, 'correlationId');
  return requested && /^[a-f0-9]{16}$/.test(requested) ? requested : null;
}

type TokenCorrelationTrust = 'client_unverified' | 'server_verified';

function correlationMeta(
  correlationId: string | null,
  correlationIdTrust: TokenCorrelationTrust | null,
  correlationIdMismatch = false,
): Record<string, unknown> {
  return {
    correlationId,
    ...(correlationId && correlationIdTrust ? { correlationIdTrust } : {}),
    ...(correlationIdMismatch ? { correlationIdMismatch: true } : {}),
  };
}

function recordTokenRejection(body: unknown, reason: string): void {
  const correlationId = tokenCorrelationId(body);
  recordDesktopOAuthRouteDiagnostic('desktop_oauth_token', {
    ...correlationMeta(
      correlationId,
      correlationId ? 'client_unverified' : null,
    ),
    outcome: 'failed',
    reason,
    status: 400,
  });
}

export const POST = v1Route(
  '[brandNamespace]/desktop-auth/token',
  async (
    request: Request,
    context: { params: Promise<{ brandNamespace: string }> },
  ): Promise<Response> => {
    const brand = await requireBrandForRoute(request, context.params);
    if (brand instanceof Response) return brand;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      recordTokenRejection(null, 'invalid_json');
      return jsonError(400, 'Request body must be valid JSON');
    }
    if (!isRecord(body)) {
      recordTokenRejection(body, 'invalid_request');
      return jsonError(400, 'Request body must be a JSON object');
    }

    const grantType = readOptionalString(body, 'grantType');
    const code = readRequiredString(body, 'code');
    const codeVerifier = readRequiredString(body, 'codeVerifier');
    const redirectUri = readRequiredString(body, 'redirectUri');
    if (code === null || codeVerifier === null || redirectUri === null) {
      recordTokenRejection(body, 'invalid_request');
      return jsonError(400, 'Invalid desktop token request');
    }
    if (grantType !== null && grantType !== 'authorization_code') {
      recordTokenRejection(body, 'unsupported_grant_type');
      return jsonError(400, 'Invalid desktop token request');
    }
    const clientDeviceId = readOptionalString(body, 'clientDeviceId');
    let correlationId = tokenCorrelationId(body);
    let correlationIdTrust: TokenCorrelationTrust | null = correlationId
      ? 'client_unverified'
      : null;
    let correlationIdMismatch = false;

    try {
      const response = Response.json(
        await exchangeDesktopOAuthCode({
          code,
          codeVerifier,
          redirectUri,
          brandDisplayName: brand.displayName,
          clientName: readOptionalString(body, 'clientName'),
          clientDeviceId,
          clientVersion: readOptionalString(body, 'clientVersion'),
          clientHostname: readOptionalString(body, 'clientHostname'),
          correlationId,
          onCorrelationIdResolved: (
            resolvedCorrelationId,
            resolvedCorrelationIdMismatch,
          ) => {
            correlationId = resolvedCorrelationId;
            correlationIdTrust = 'server_verified';
            correlationIdMismatch = resolvedCorrelationIdMismatch;
          },
          createdIp: resolveTrustedClientIp(request),
        }),
      );
      recordDesktopOAuthRouteDiagnostic('desktop_oauth_token', {
        ...correlationMeta(
          correlationId,
          correlationIdTrust,
          correlationIdMismatch,
        ),
        outcome: 'success',
      });
      return response;
    } catch (error) {
      recordDesktopOAuthRouteDiagnostic('desktop_oauth_token', {
        ...correlationMeta(
          correlationId,
          correlationIdTrust,
          correlationIdMismatch,
        ),
        outcome: 'failed',
        reason:
          error instanceof DesktopOAuthServiceError
            ? error.reason
            : 'unexpected_error',
        status: error instanceof DesktopOAuthServiceError ? error.status : null,
      });
      if (error instanceof DesktopOAuthServiceError) {
        return jsonError(error.status, error.message);
      }
      throw error;
    }
  },
);
