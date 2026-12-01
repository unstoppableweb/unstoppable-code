import { accountRoute } from '@/lib/observability/api-route';
import { scheduleFormerMemberCloudProjectArchive } from '@/lib/cloud/cloud-former-member-archive';
import { changeMemberRole, removeMember } from '@/lib/teams/team-service';
import {
  parseJsonBody,
  readString,
  teamErrorResponse,
} from '@/lib/teams/route-support';
import { isOrganizationRole } from '@/lib/teams/types';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

interface RouteContext {
  params: Promise<{ orgId: string; memberId: string }>;
}

export const PATCH = accountRoute(
  'organizations/[orgId]/members/[memberId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) {
      return parsed.response;
    }

    const role = readString(parsed.body, 'role');
    if (role === undefined || role === null || !isOrganizationRole(role)) {
      return jsonError(400, 'role must be a valid organization role');
    }

    const { orgId, memberId } = await params;
    try {
      const detail = await changeMemberRole(authResult.user, orgId, memberId, {
        role,
      });
      return Response.json(detail);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);

export const DELETE = accountRoute(
  'organizations/[orgId]/members/[memberId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { orgId, memberId } = await params;
    try {
      const detail = await removeMember(authResult.user, orgId, memberId, {
        onMemberRemoved: scheduleFormerMemberCloudProjectArchive,
      });
      return Response.json(detail);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
