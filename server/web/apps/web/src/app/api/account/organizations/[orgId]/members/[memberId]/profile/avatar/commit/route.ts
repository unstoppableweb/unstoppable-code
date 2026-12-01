import { accountRoute } from '@/lib/observability/api-route';
import {
  AVATAR_COMMIT_ERROR,
  AVATAR_MODERATION_ERROR,
  type AvatarCommitResponse,
} from '@/lib/account-api-contracts';
import { isRecord } from '@/lib/api-utils';
import { isOrgMemberAvatarPath } from '@/lib/uploads/gcs-config';
import {
  moderateAndPublish,
  type ModerationResult,
} from '@/lib/uploads/gcs-storage';
import { loggerFor } from '@/lib/logger';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { requireMembership, resolveOrgMember } from '@/lib/teams/team-service';
import { canManageMembers } from '@/lib/teams/team-permissions';
import { setMemberAvatarOverride } from '@/lib/teams/member-profile-override-service';

const logger = loggerFor('org-member-avatar-commit');

interface RouteContext {
  params: Promise<{ orgId: string; memberId: string }>;
}

export const POST = accountRoute(
  'organizations/[orgId]/members/[memberId]/profile/avatar/commit',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonError(400, AVATAR_COMMIT_ERROR);
    }

    if (!isRecord(body) || typeof body.filePath !== 'string') {
      return jsonError(400, AVATAR_COMMIT_ERROR);
    }

    const { orgId, memberId } = await params;

    // Authorization: only publish objects under this org+member's own avatar
    // prefix, so a body-supplied path cannot target another org's or member's
    // quarantined upload.
    if (!isOrgMemberAvatarPath(body.filePath, orgId, memberId)) {
      return jsonError(403, AVATAR_COMMIT_ERROR);
    }

    // Verify the caller is an OWNER/ADMIN of this org and the target is a member
    // BEFORE publishing. Path scoping above only ties the object to the URL
    // org+member, not to the caller's role, so without this check any
    // authenticated member holding a valid quarantined path could force
    // moderateAndPublish to copy the object into the public bucket. Mirrors the
    // upload-url route's gate.
    try {
      const membership = await requireMembership(authResult.user.id, orgId);
      if (!canManageMembers(membership.role)) {
        return jsonError(403, AVATAR_COMMIT_ERROR);
      }
      await resolveOrgMember(membership.orgId, memberId);
    } catch (error) {
      return teamErrorResponse(error);
    }

    let moderation: ModerationResult;
    try {
      moderation = await moderateAndPublish(body.filePath);
    } catch (error) {
      // Vision/GCS failures should surface as the contract JSON error, not a
      // generic 500, so the client's error parsing stays consistent.
      logger.error('moderateAndPublish failed', { error });
      return jsonError(500, AVATAR_COMMIT_ERROR);
    }

    if (!moderation.isSafe) {
      return jsonError(422, AVATAR_MODERATION_ERROR);
    }

    try {
      const updated = await setMemberAvatarOverride({
        viewer: authResult.user,
        orgId,
        userId: memberId,
        imageUrl: moderation.url,
      });
      return Response.json({
        image: updated.image ?? moderation.url,
      } satisfies AvatarCommitResponse);
    } catch (error) {
      // The image is already published; a persistence failure still maps to the
      // contract error so the client gets JSON rather than a generic 500.
      logger.error('Persisting org-member avatar override failed', { error });
      return teamErrorResponse(error);
    }
  },
);
