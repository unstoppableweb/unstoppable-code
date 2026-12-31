import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { getPublishedCampaignConfig } from '@/lib/notification-campaigns/config-service';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ brandNamespace: string }>;
}

export const GET = v1Route(
  '[brandNamespace]/notification-campaigns',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;

    const config = await getPublishedCampaignConfig(brand.id);
    if (config === null) {
      return Response.json(
        { error: 'not-published' },
        { status: 404, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    return Response.json(config, {
      headers: {
        'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400',
      },
    });
  },
);
