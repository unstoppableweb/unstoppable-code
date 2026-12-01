import { accountRoute } from '@/lib/observability/api-route';
import {
  isAllowedAvatarMimeType,
  MAX_AVATAR_UPLOAD_BYTES,
} from '@/lib/account-api-contracts';
import { createSignedOrgLogoUploadUrl } from '@/lib/uploads/gcs-storage';
import { isRecord } from '@/lib/api-utils';
import { loggerFor } from '@/lib/logger';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { requireMembership } from '@/lib/teams/team-service';
import { canEditOrg } from '@/lib/teams/team-permissions';
import {
  ORG_LOGO_UPLOAD_ERROR,
  type OrgLogoUploadUrlResponse,
} from '@/lib/teams/types';

const logger = loggerFor('org-logo-upload-url');

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const POST = accountRoute(
  'organizations/[orgId]/logo/upload-url',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonError(400, ORG_LOGO_UPLOAD_ERROR);
    }

    if (!isRecord(body) || !isAllowedAvatarMimeType(body.mimeType)) {
      return jsonError(400, ORG_LOGO_UPLOAD_ERROR);
    }

    const size = body.size;
    if (
      typeof size !== 'number' ||
      !Number.isFinite(size) ||
      size <= 0 ||
      size > MAX_AVATAR_UPLOAD_BYTES
    ) {
      return jsonError(400, ORG_LOGO_UPLOAD_ERROR);
    }

    const { orgId } = await params;

    try {
      const membership = await requireMembership(authResult.user.id, orgId);
      if (!canEditOrg(membership.role)) {
        return jsonError(403, ORG_LOGO_UPLOAD_ERROR);
      }
    } catch (error) {
      return teamErrorResponse(error);
    }

    try {
      const { filePath, uploadUrl } = await createSignedOrgLogoUploadUrl({
        orgExternalId: orgId,
        mimeType: body.mimeType,
        size,
      });
      return Response.json({
        filePath,
        uploadUrl,
      } satisfies OrgLogoUploadUrlResponse);
    } catch (error) {
      // Misconfigured credentials / missing bucket is a server-side failure, so
      // surface it as the contract JSON error with a 5xx status rather than a 400
      // that would imply bad client input.
      logger.error('createSignedOrgLogoUploadUrl failed', { error });
      return jsonError(500, ORG_LOGO_UPLOAD_ERROR);
    }
  },
);
