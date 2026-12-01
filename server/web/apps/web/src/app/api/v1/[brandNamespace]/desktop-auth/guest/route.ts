import { v1Route } from '@/lib/observability/api-route';
import {
  isRecord,
  jsonError,
  readOptionalString,
  readRequiredString,
} from '@/app/api/v1/[brandNamespace]/desktop-auth/_lib';
import { requireBrandForRoute } from '@/lib/brand';
import { consumeGuestAuthRateLimit } from '@/lib/desktop-auth/guest-rate-limit';
import { DesktopOAuthServiceError } from '@/lib/desktop-oauth-service';
import { mintGuestSession } from '@/lib/guest-auth-service';
import { resolveTrustedClientIp } from '@/lib/client-ip';

export const POST = v1Route(
  '[brandNamespace]/desktop-auth/guest',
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
      return jsonError(400, 'Request body must be valid JSON');
    }
    if (!isRecord(body)) {
      return jsonError(400, 'Request body must be a JSON object');
    }

    const clientDeviceId = readRequiredString(body, 'clientDeviceId');
    if (clientDeviceId === null) {
      return jsonError(400, 'Invalid guest session request');
    }

    const rateLimit = consumeGuestAuthRateLimit(request, clientDeviceId);
    if (rateLimit.limited) {
      return Response.json(
        { error: 'Too many requests' },
        {
          status: 429,
          headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) },
        },
      );
    }

    try {
      return Response.json(
        await mintGuestSession({
          brandId: brand.id,
          clientDeviceId,
          clientName: readOptionalString(body, 'clientName'),
          clientVersion: readOptionalString(body, 'clientVersion'),
          clientHostname: readOptionalString(body, 'clientHostname'),
          brandDisplayName: brand.displayName,
          createdIp: resolveTrustedClientIp(request),
        }),
      );
    } catch (error) {
      if (error instanceof DesktopOAuthServiceError) {
        return jsonError(error.status, error.message);
      }
      throw error;
    }
  },
);
