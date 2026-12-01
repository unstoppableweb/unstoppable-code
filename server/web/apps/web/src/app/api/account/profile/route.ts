import { accountRoute } from '@/lib/observability/api-route';
import {
  PROFILE_NAME_MAX_LENGTH,
  PROFILE_NAME_MIN_LENGTH,
  UPDATE_PROFILE_ERROR,
  type UpdateProfileResponse,
} from '@/lib/account-api-contracts';
import { updateUserProfile } from '@/lib/account/profile-service';
import { isRecord } from '@/lib/api-utils';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';

interface ParsedProfileUpdate {
  name?: string;
  /** PATCH only clears the avatar; setting a new one goes through the
   * moderated avatar-commit flow, never a raw URL on this route. */
  image?: null;
}

function parseProfileUpdate(value: unknown): ParsedProfileUpdate | null {
  if (!isRecord(value)) {
    return null;
  }

  const parsed: ParsedProfileUpdate = {};

  if ('name' in value) {
    const name = value.name;
    if (typeof name !== 'string') {
      return null;
    }
    const trimmed = name.trim();
    if (
      trimmed.length < PROFILE_NAME_MIN_LENGTH ||
      trimmed.length > PROFILE_NAME_MAX_LENGTH
    ) {
      return null;
    }
    parsed.name = trimmed;
  }

  if ('image' in value) {
    // Only `null` (clear) is accepted here. Publishing a new avatar URL must go
    // through the avatar-commit route so the bytes are moderated by Vision
    // SafeSearch first; accepting an arbitrary string would let a caller set an
    // unmoderated or external image directly.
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
  'profile',
  async (request: Request): Promise<Response> => {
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

    // Authorization: writes always target the current session user; the request
    // body cannot name a different user.
    const updated = await updateUserProfile({
      userId: authResult.user.id,
      data: parsed,
      headers: request.headers,
    });

    return Response.json(updated satisfies UpdateProfileResponse);
  },
);
