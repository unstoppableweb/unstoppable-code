import { retryPersonalOrganizationUpgradeInvalidations } from '@/lib/teams/personal-organization-upgrade';
import { loggerFor } from '@/lib/logger';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { buildCanopyAccountResponseForApiUser } from '@/lib/canopy-account-response';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';

export const GET = v1Route(
  '[brandNamespace]/account',
  async (
    request: Request,
    context: { params: Promise<{ brandNamespace: string }> },
  ): Promise<Response> => {
    const brand = await requireBrandForRoute(request, context.params);
    if (brand instanceof Response) return brand;

    const authResult = await getCurrentCanopyApiUser(request);

    if (!authResult.ok) {
      return Response.json(
        { error: authResult.error },
        { status: authResult.status },
      );
    }

    await retryPersonalOrganizationUpgradeInvalidations(
      authResult.user.id,
    ).catch((error: unknown) =>
      loggerFor('teams/personal-organization-upgrade').warn(
        'promotion_policy_refresh_pending',
        { error },
      ),
    );
    return Response.json(
      await buildCanopyAccountResponseForApiUser(authResult.user),
    );
  },
);
