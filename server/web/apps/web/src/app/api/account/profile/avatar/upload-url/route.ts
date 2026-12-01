import { accountRoute } from '@/lib/observability/api-route';
import {
  AVATAR_UPLOAD_ERROR,
  type AvatarUploadUrlResponse,
  isAllowedAvatarMimeType,
  MAX_AVATAR_UPLOAD_BYTES,
} from '@/lib/account-api-contracts';
import { createSignedUploadUrl } from '@/lib/uploads/gcs-storage';
import { isRecord } from '@/lib/api-utils';
import { loggerFor } from '@/lib/logger';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';

const logger = loggerFor('avatar-upload-url');

export const POST = accountRoute(
  'profile/avatar/upload-url',
  async (request: Request): Promise<Response> => {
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

    let filePath: string;
    let uploadUrl: string;

    try {
      ({ filePath, uploadUrl } = await createSignedUploadUrl({
        userExternalId: authResult.user.externalId,
        mimeType: body.mimeType,
        size,
      }));
    } catch (error) {
      // Misconfigured credentials / missing bucket is a server-side failure, so
      // surface it as the contract JSON error with a 5xx status (matching the
      // commit route) rather than a 400 that would imply bad client input.
      logger.error('createSignedUploadUrl failed', { error });
      return jsonError(500, AVATAR_UPLOAD_ERROR);
    }

    return Response.json({
      filePath,
      uploadUrl,
    } satisfies AvatarUploadUrlResponse);
  },
);
