import { accountRoute } from '@/lib/observability/api-route';
import {
  UPDATE_PUBLIC_PROFILE_ERROR,
  USERNAME_TAKEN_ERROR,
  type PublicProfileSettingsResponse,
  type UpdatePublicProfileRequest,
} from '@/lib/account-api-contracts';
import {
  getPublicProfileSettings,
  upsertPublicProfile,
  PublicProfileValidationError,
  UsernameTakenError,
} from '@/lib/profile/public-profile-settings-service';
import { isRecord } from '@/lib/api-utils';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';

function parseUpdate(value: unknown): UpdatePublicProfileRequest | null {
  if (!isRecord(value)) {
    return null;
  }
  const parsed: UpdatePublicProfileRequest = {};

  if ('username' in value) {
    if (typeof value.username !== 'string') {
      return null;
    }
    parsed.username = value.username;
  }
  if ('enabled' in value) {
    if (typeof value.enabled !== 'boolean') {
      return null;
    }
    parsed.enabled = value.enabled;
  }
  if ('bio' in value) {
    if (value.bio !== null && typeof value.bio !== 'string') {
      return null;
    }
    parsed.bio = value.bio;
  }
  if ('links' in value) {
    if (!Array.isArray(value.links)) {
      return null;
    }
    // Shape is validated in the service (validateSocialLinks); the route only
    // guards the top-level container type here.
    parsed.links = value.links;
  }
  if ('showCost' in value) {
    if (typeof value.showCost !== 'boolean') {
      return null;
    }
    parsed.showCost = value.showCost;
  }
  if ('showHeatmap' in value) {
    if (typeof value.showHeatmap !== 'boolean') {
      return null;
    }
    parsed.showHeatmap = value.showHeatmap;
  }

  if (Object.keys(parsed).length === 0) {
    return null;
  }
  return parsed;
}

export const GET = accountRoute(
  'public-profile',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const settings = await getPublicProfileSettings(authResult.user.id);
    return Response.json({ settings } satisfies PublicProfileSettingsResponse);
  },
);

export const PATCH = accountRoute(
  'public-profile',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonError(400, UPDATE_PUBLIC_PROFILE_ERROR);
    }

    const parsed = parseUpdate(body);
    if (!parsed) {
      return jsonError(400, UPDATE_PUBLIC_PROFILE_ERROR);
    }

    try {
      const settings = await upsertPublicProfile(authResult.user.id, parsed);
      return Response.json({
        settings,
      } satisfies PublicProfileSettingsResponse);
    } catch (error) {
      if (error instanceof UsernameTakenError) {
        return jsonError(409, USERNAME_TAKEN_ERROR);
      }
      if (error instanceof PublicProfileValidationError) {
        return jsonError(400, UPDATE_PUBLIC_PROFILE_ERROR);
      }
      throw error;
    }
  },
);
