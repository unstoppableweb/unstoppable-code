import { getRecommendationProfile } from '@/lib/account/onboarding-profile-service';
import { toProfileRoleId } from '@/lib/account/profile-role';
import { getCurrentSessionUser } from '@/lib/session-user';

/**
 * `GET /api/account/onboarding-profile`. The route handler and the
 * server-rendered first screen share this responder, so the read has one
 * authorization path and one reader.
 */
export async function respondOnboardingProfile(
  request: Request,
): Promise<Response> {
  const authResult = await getCurrentSessionUser(request);
  if (!authResult.ok) return authResult.response;
  const profile = await getRecommendationProfile(authResult.user.id);
  return Response.json(
    { profileRoles: profile.profileRoles.map(toProfileRoleId) },
    { headers: { 'Cache-Control': 'private, no-store' } },
  );
}
