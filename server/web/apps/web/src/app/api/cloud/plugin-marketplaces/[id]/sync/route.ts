import { cloudRoute } from '@/lib/observability/api-route';
import { syncOwnedPluginMarketplace } from '@/lib/plugin-marketplaces/marketplace-service';
import { syncMarketplaceResponse } from '@/lib/plugin-marketplaces/route-handlers';
import { resolveMarketplaceRouteContext } from '../../_lib';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export const POST = cloudRoute(
  'plugin-marketplaces/[id]/sync',
  async (request: Request, routeContext: RouteContext) => {
    const context = await resolveMarketplaceRouteContext(request);
    if (context instanceof Response) return context;
    const { id } = await routeContext.params;
    return syncMarketplaceResponse(id, request, (externalId, sync) =>
      syncOwnedPluginMarketplace(context.user, externalId, sync),
    );
  },
);
