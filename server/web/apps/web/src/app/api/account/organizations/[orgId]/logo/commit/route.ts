import { accountRoute } from '@/lib/observability/api-route';
import { isRecord } from '@/lib/api-utils';
import { isOwnOrgLogoPath } from '@/lib/uploads/gcs-config';
import {
  moderateAndPublish,
  type ModerationResult,
} from '@/lib/uploads/gcs-storage';
import { loggerFor } from '@/lib/logger';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { teamErrorResponse } from '@/lib/teams/route-support';
import {
  requireMembership,
  setOrganizationLogo,
} from '@/lib/teams/team-service';
import { canEditOrg } from '@/lib/teams/team-permissions';
import {
  ORG_LOGO_COMMIT_ERROR,
  ORG_LOGO_MODERATION_ERROR,
} from '@/lib/teams/types';

const logger = loggerFor('org-logo-commit');

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const POST = accountRoute(
  'organizations/[orgId]/logo/commit',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonError(400, ORG_LOGO_COMMIT_ERROR);
    }

    if (!isRecord(body) || typeof body.filePath !== 'string') {
      return jsonError(400, ORG_LOGO_COMMIT_ERROR);
    }

    const { orgId } = await params;

    // Authorization: only publish objects under this org's own logo prefix, so a
    // body-supplied path cannot target another org's quarantined upload.
    if (!isOwnOrgLogoPath(body.filePath, orgId)) {
      return jsonError(403, ORG_LOGO_COMMIT_ERROR);
    }

    // Verify the caller is an OWNER/ADMIN of this org BEFORE publishing. Path
    // scoping above only ties the object to the URL orgId, not to the caller's
    // role, so without this check any authenticated member holding a valid
    // quarantined path could force moderateAndPublish to copy the object into the
    // public bucket — setOrganizationLogo would later 403, but the image would
    // already be public. Mirrors the upload-url route's gate.
    try {
      const membership = await requireMembership(authResult.user.id, orgId);
      if (!canEditOrg(membership.role)) {
        return jsonError(403, ORG_LOGO_COMMIT_ERROR);
      }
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
      return jsonError(500, ORG_LOGO_COMMIT_ERROR);
    }

    if (!moderation.isSafe) {
      return jsonError(422, ORG_LOGO_MODERATION_ERROR);
    }

    try {
      const detail = await setOrganizationLogo(
        authResult.user,
        orgId,
        moderation.url,
      );
      return Response.json(detail);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
