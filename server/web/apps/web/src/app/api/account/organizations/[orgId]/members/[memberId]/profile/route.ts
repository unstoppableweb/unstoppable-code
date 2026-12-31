import { accountRoute } from '@/lib/observability/api-route';
import {
  PROFILE_NAME_MAX_LENGTH,
  PROFILE_NAME_MIN_LENGTH,
  UPDATE_PROFILE_ERROR,
  type UpdateProfileResponse,
} from '@/lib/account-api-contracts';
import { isRecord } from '@/lib/api-utils';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { setMemberProfileOverride } from '@/lib/teams/member-profile-override-service';

interface RouteContext {
  params: Promise<{ orgId: string; memberId: string }>;
}

interface ParsedProfileUpdate {
  name?: string | null;
  image?: null;
}

function parseProfileUpdate(value: unknown): ParsedProfileUpdate | null {
  if (!isRecord(value)) {
    return null;
  }

  const parsed: ParsedProfileUpdate = {};

  if ('name' in value) {
    const name = value.name;
    if (name === null) {
      parsed.name = null;
    } else if (typeof name !== 'string') {
      return null;
    } else {
      const trimmed = name.trim();
      if (
        trimmed.length < PROFILE_NAME_MIN_LENGTH ||
        trimmed.length > PROFILE_NAME_MAX_LENGTH
      ) {
        return null;
      }
      parsed.name = trimmed;
    }
  }

  if ('image' in value) {
    if (value.image !== null) {
      return null;
    }
    parsed.image = null;
  }

  if (parsed.name === undefined && parsed.image === undefined) {
    return null;
  }

  return parsed;
}

export const PATCH = accountRoute(
  'organizations/[orgId]/members/[memberId]/profile',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonError(400, UPDATE_PROFILE_ERROR);
    }

    const parsed = parseProfileUpdate(body);
    if (!parsed) {
      return jsonError(400, UPDATE_PROFILE_ERROR);
    }

    const { orgId, memberId } = await params;

    try {
      const updated = await setMemberProfileOverride({
        viewer: authResult.user,
        orgId,
        userId: memberId,
        data: parsed,
      });
      return Response.json(updated satisfies UpdateProfileResponse);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
