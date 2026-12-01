import { accountRoute } from '@/lib/observability/api-route';
import {
  AVATAR_UPLOAD_ERROR,
  type AvatarUploadUrlResponse,
  isAllowedAvatarMimeType,
  MAX_AVATAR_UPLOAD_BYTES,
} from '@/lib/account-api-contracts';
import { createSignedOrgMemberAvatarUploadUrl } from '@/lib/uploads/gcs-storage';
import { isRecord } from '@/lib/api-utils';
import { loggerFor } from '@/lib/logger';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { requireMembership, resolveOrgMember } from '@/lib/teams/team-service';
import { canManageMembers } from '@/lib/teams/team-permissions';

const logger = loggerFor('org-member-avatar-upload-url');

interface RouteContext {
  params: Promise<{ orgId: string; memberId: string }>;
}

export const POST = accountRoute(
  'organizations/[orgId]/members/[memberId]/profile/avatar/upload-url',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonError(400, AVATAR_UPLOAD_ERROR);
    }

    if (!isRecord(body) || !isAllowedAvatarMimeType(body.mimeType)) {
      return jsonError(400, AVATAR_UPLOAD_ERROR);
    }

    const size = body.size;
    if (
      typeof size !== 'number' ||
      !Number.isFinite(size) ||
      size <= 0 ||
      size > MAX_AVATAR_UPLOAD_BYTES
    ) {
      return jsonError(400, AVATAR_UPLOAD_ERROR);
    }

    const { orgId, memberId } = await params;

    // Admin gate before issuing a signed write URL: the caller must be an
    // OWNER/ADMIN of the org and the target must be a member of it.
    try {
      const membership = await requireMembership(authResult.user.id, orgId);
      if (!canManageMembers(membership.role)) {
        return jsonError(403, AVATAR_UPLOAD_ERROR);
      }
      await resolveOrgMember(membership.orgId, memberId);
    } catch (error) {
      return teamErrorResponse(error);
    }

    try {
      const { filePath, uploadUrl } =
        await createSignedOrgMemberAvatarUploadUrl({
          orgExternalId: orgId,
          userExternalId: memberId,
          mimeType: body.mimeType,
          size,
        });
      return Response.json({
        filePath,
        uploadUrl,
      } satisfies AvatarUploadUrlResponse);
    } catch (error) {
      // Misconfigured credentials / missing bucket is a server-side failure, so
      // surface it as the contract JSON error with a 5xx status rather than a 400
      // that would imply bad client input.
      logger.error('createSignedOrgMemberAvatarUploadUrl failed', { error });
      return jsonError(500, AVATAR_UPLOAD_ERROR);
    }
  },
);
