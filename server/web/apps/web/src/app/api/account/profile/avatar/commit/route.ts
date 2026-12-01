import { accountRoute } from '@/lib/observability/api-route';
import {
  AVATAR_COMMIT_ERROR,
  AVATAR_MODERATION_ERROR,
  type AvatarCommitResponse,
} from '@/lib/account-api-contracts';
import { updateUserProfile } from '@/lib/account/profile-service';
import { isRecord } from '@/lib/api-utils';
import { isOwnAvatarPath } from '@/lib/uploads/gcs-config';
import {
  moderateAndPublish,
  type ModerationResult,
} from '@/lib/uploads/gcs-storage';
import { loggerFor } from '@/lib/logger';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';

const logger = loggerFor('avatar-commit');

export const POST = accountRoute(
  'profile/avatar/commit',
  async (request: Request): Promise<Response> => {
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

    // Authorization: only publish objects under the caller's own avatar prefix,
    // so a body-supplied path cannot target another user's quarantined upload.
    if (!isOwnAvatarPath(body.filePath, authResult.user.externalId)) {
      return jsonError(403, AVATAR_COMMIT_ERROR);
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

    let updated: Awaited<ReturnType<typeof updateUserProfile>>;

    try {
      updated = await updateUserProfile({
        userId: authResult.user.id,
        data: { image: moderation.url },
        headers: request.headers,
      });
    } catch (error) {
      // The image is already published; a persistence failure still maps to the
      // contract error so the client gets JSON rather than a generic 500.
      logger.error('Persisting avatar URL failed', { error });
      return jsonError(500, AVATAR_COMMIT_ERROR);
    }

    return Response.json({
      image: updated.image ?? moderation.url,
    } satisfies AvatarCommitResponse);
  },
);
