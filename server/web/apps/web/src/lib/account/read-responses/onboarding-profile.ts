import { getRecommendationProfile } from '@/lib/account/onboarding-profile-service';
import { toProfileRoleId } from '@/lib/account/profile-role';
import { getCurrentSessionUser } from '@/lib/session-user';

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
