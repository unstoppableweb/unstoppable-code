import { accountRoute } from '@/lib/observability/api-route';
import {
  parseOnboardingProfileUpdate,
  updateOnboardingProfile,
} from '@/lib/account/onboarding-profile-service';
import { respondOnboardingProfile } from '@/lib/account/read-responses/onboarding-profile';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';

const UPDATE_ERROR = 'Invalid onboarding profile update';

export const GET = accountRoute('onboarding-profile', respondOnboardingProfile);

export const PATCH = accountRoute(
  'onboarding-profile',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) return authResult.response;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonError(400, UPDATE_ERROR);
    }

    const parsed = parseOnboardingProfileUpdate(body);
    if (!parsed) return jsonError(400, UPDATE_ERROR);

    // Authorization: writes always target the session user; the body cannot
    // name a different one.
    const updated = await updateOnboardingProfile(authResult.user.id, parsed);
    return Response.json(updated);
  },
);
