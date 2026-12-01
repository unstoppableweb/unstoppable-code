import { cloudRoute } from '@/lib/observability/api-route';
import { listPluginMarketplaces } from '@/lib/plugin-marketplaces/marketplace-service';
import { addMarketplaceResponse } from '@/lib/plugin-marketplaces/route-handlers';
import {
  marketplaceErrorResponse,
  resolveMarketplaceRouteContext,
} from './_lib';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const GET = cloudRoute(
  'plugin-marketplaces',
  async (request: Request) => {
    const context = await resolveMarketplaceRouteContext(request);
    if (context instanceof Response) return context;
    try {
      return Response.json({
        marketplaces: await listPluginMarketplaces(
          context.user,
          context.brandExternalId,
          new URL(request.url).searchParams,
        ),
      });
    } catch (error) {
      const response = marketplaceErrorResponse(error);
      if (response !== null) return response;
      throw error;
    }
  },
);

export const POST = cloudRoute(
  'plugin-marketplaces',
  async (request: Request) => {
    const context = await resolveMarketplaceRouteContext(request);
    if (context instanceof Response) return context;
    return addMarketplaceResponse(context.user, request);
  },
);
