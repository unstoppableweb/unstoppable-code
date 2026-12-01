import {
  PLUGIN_CATALOG_API_VERSION,
  type CuratedPluginListResponse,
} from '@canopy/protocol/plugin-catalog';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { isCuratedPluginCatalogEnabled } from '@/lib/feature-flags/curated-plugins';
import { v1Route } from '@/lib/observability/api-route';
import { listActiveCuratedPlugins } from '@/lib/curated-plugins/catalog-service';
import { getRecommendationProfile } from '@/lib/account/onboarding-profile-service';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ brandNamespace: string }>;
}

export const GET = v1Route(
  '[brandNamespace]/plugins/curated',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;

    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) {
      return Response.json({ error: auth.error }, { status: auth.status });
    }

    // Launch gate: while off, authenticated clients see a verified-empty
    // catalog — indistinguishable from "nothing curated yet", which the
    // desktop already degrades to cleanly.
    if (!(await isCuratedPluginCatalogEnabled())) {
      const empty: CuratedPluginListResponse = {
        version: PLUGIN_CATALOG_API_VERSION,
        plugins: [],
      };
      return Response.json(empty);
    }

    const { profileRoles } = await getRecommendationProfile(auth.user.id);
    const response: CuratedPluginListResponse = {
      version: PLUGIN_CATALOG_API_VERSION,
      plugins: await listActiveCuratedPlugins(brand.id, profileRoles),
    };
    return Response.json(response);
  },
);
