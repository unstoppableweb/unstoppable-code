import { accountRoute } from '@/lib/observability/api-route';
import {
  deleteOrganization,
  getOrganizationDetail,
  setOrganizationLogo,
  updateOrganization,
} from '@/lib/teams/team-service';
import { parseJsonBody, teamErrorResponse } from '@/lib/teams/route-support';
import { isRecord } from '@/lib/api-utils';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import type { OrganizationDetail } from '@/lib/teams/types';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const GET = accountRoute(
  'organizations/[orgId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { orgId } = await params;
    try {
      const detail = await getOrganizationDetail(authResult.user, orgId);
      return Response.json(detail);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);

export const PATCH = accountRoute(
  'organizations/[orgId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) {
      return parsed.response;
    }

    const body = parsed.body;
    if (!isRecord(body)) {
      return jsonError(400, 'Request body must be an object');
    }

    const hasName = 'name' in body;
    const hasLogoUrl = 'logoUrl' in body;

    if (!hasName && !hasLogoUrl) {
      return jsonError(400, 'name or logoUrl is required');
    }

    if (hasName && typeof body.name !== 'string') {
      return jsonError(400, 'name must be a string');
    }

    if (hasLogoUrl && body.logoUrl !== null) {
      return jsonError(400, 'logoUrl must be null');
    }

    const { orgId } = await params;
    try {
      let detail: OrganizationDetail | null = null;
      if (hasName && typeof body.name === 'string') {
        detail = await updateOrganization(authResult.user, orgId, {
          name: body.name,
        });
      }
      if (hasLogoUrl) {
        detail = await setOrganizationLogo(authResult.user, orgId, null);
      }
      if (!detail) {
        detail = await getOrganizationDetail(authResult.user, orgId);
      }
      return Response.json(detail);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);

export const DELETE = accountRoute(
  'organizations/[orgId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { orgId } = await params;
    try {
      await deleteOrganization(authResult.user, orgId);
      return new Response(null, { status: 204 });
    } catch (error) {
      return teamErrorResponse(error, { organizationId: orgId });
    }
  },
);
