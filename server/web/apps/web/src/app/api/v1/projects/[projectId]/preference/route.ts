import { consumeOrgProjectBearerRateLimit } from '@/lib/tracked-workspaces/bearer-rate-limit';
import { v1Route } from '@/lib/observability/api-route';
import {
  bearerErrorResponse,
  jsonError,
  parseDeviceIdParam,
  readJsonBody,
  requireOrgProjectsApiUser,
} from '@/lib/tracked-workspaces/bearer-support';
import { parseSetOrgProjectPreferenceRequest } from '@/lib/tracked-workspaces/request-parsers';
import { setPreference } from '@/lib/tracked-workspaces/tracked-workspace-mutations';

interface RouteContext {
  params: Promise<{ projectId: string }>;
}

export const PUT = v1Route(
  'projects/[projectId]/preference',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const auth = await requireOrgProjectsApiUser(request, { growth: false });
    if (!auth.ok) return auth.response;
    const rateLimit = consumeOrgProjectBearerRateLimit(
      auth.user.id,
      'preference',
    );
    if (rateLimit.limited) {
      return Response.json(
        { error: 'Too many requests' },
        {
          status: 429,
          headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) },
        },
      );
    }

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const parsed = parseSetOrgProjectPreferenceRequest(body.value);
    if (!parsed.ok) return jsonError(400, parsed.error);
    const deviceId = parseDeviceIdParam(
      typeof body.value === 'object' &&
        body.value !== null &&
        'deviceId' in body.value &&
        typeof body.value.deviceId === 'string'
        ? body.value.deviceId
        : undefined,
    );
    if (!deviceId.ok) return jsonError(400, deviceId.error);

    const { projectId } = await context.params;
    try {
      const summary = await setPreference(
        auth.user,
        projectId,
        parsed.value.preference,
        deviceId.value,
      );
      return Response.json(summary);
    } catch (error) {
      return bearerErrorResponse(error);
    }
  },
);
