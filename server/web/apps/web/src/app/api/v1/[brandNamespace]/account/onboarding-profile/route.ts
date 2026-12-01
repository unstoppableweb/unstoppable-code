import {
  parseOnboardingProfileUpdate,
  updateOnboardingProfile,
} from '@/lib/account/onboarding-profile-service';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';

const UPDATE_ERROR = 'Invalid onboarding profile update';

interface RouteContext {
  params: Promise<{ brandNamespace: string }>;
}

export const PATCH = v1Route(
  '[brandNamespace]/account/onboarding-profile',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;

    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) {
      return Response.json({ error: auth.error }, { status: auth.status });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: UPDATE_ERROR }, { status: 400 });
    }
    const parsed = parseOnboardingProfileUpdate(body);
    if (!parsed) {
      return Response.json({ error: UPDATE_ERROR }, { status: 400 });
    }

    return Response.json(await updateOnboardingProfile(auth.user.id, parsed));
  },
);
