import type { RefreshOrgProjectRepositoriesRequest } from '@canopy/protocol/org-projects';
import { v1Route } from '@/lib/observability/api-route';
import { consumeOrgProjectBearerRateLimit } from '@/lib/tracked-workspaces/bearer-rate-limit';
import {
  bearerErrorResponse,
  jsonError,
  readJsonBody,
  requireOrgProjectsApiUser,
} from '@/lib/tracked-workspaces/bearer-support';
import { refreshOrganizationRepositoriesForMember } from '@/lib/tracked-workspaces/organization-project-member-refresh';
import { isUuid } from '@/lib/uuid';

function parseRequest(
  value: unknown,
): RefreshOrgProjectRepositoriesRequest | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('organizationId' in value) ||
    typeof value.organizationId !== 'string' ||
    !isUuid(value.organizationId)
  ) {
    return null;
  }
  return { organizationId: value.organizationId };
}

/**
 * The desktop Add project dialog's refresh (CAN-3489): re-read the
 * organization's repositories from GitHub through the seeding pass, so a new
 * repository is listed the next time the catalog is read. Seeding creates
 * projects, so this is growth and the org-projects flag gates it. The service
 * requires membership and the teams entitlement, throttles per organization,
 * and answers within a time box; the body reports what happened.
 */
export const POST = v1Route(
  'projects/repositories/refresh',
  async (request: Request): Promise<Response> => {
    const auth = await requireOrgProjectsApiUser(request);
    if (!auth.ok) return auth.response;
    const rateLimit = consumeOrgProjectBearerRateLimit(
      auth.user.id,
      'repository-refresh',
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
    const parsed = parseRequest(body.value);
    if (!parsed) return jsonError(400, 'organizationId must be a UUID');

    try {
      return Response.json(
        await refreshOrganizationRepositoriesForMember(
          auth.user,
          parsed.organizationId,
        ),
      );
    } catch (error) {
      return bearerErrorResponse(error);
    }
  },
);
