import { v1Route } from '@/lib/observability/api-route';
import { syncUserOwnedPluginMarketplace } from '@/lib/plugin-marketplaces/marketplace-service';
import {
  resolveV1MarketplaceUser,
  syncMarketplaceResponse,
} from '@/lib/plugin-marketplaces/route-handlers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export const POST = v1Route(
  'plugin-marketplaces/[id]/sync',
  async (request: Request, routeContext: RouteContext) => {
    const user = await resolveV1MarketplaceUser(request);
    if (user instanceof Response) return user;
    const { id } = await routeContext.params;
    return syncMarketplaceResponse(id, request, (externalId, sync) =>
      syncUserOwnedPluginMarketplace(user, externalId, sync),
    );
  },
);
