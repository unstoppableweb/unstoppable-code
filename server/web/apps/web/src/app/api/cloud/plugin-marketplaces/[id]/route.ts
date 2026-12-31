import { cloudRoute } from '@/lib/observability/api-route';
import { deleteOwnedPluginMarketplace } from '@/lib/plugin-marketplaces/marketplace-service';
import { isUuid } from '@/lib/uuid';
import { jsonError } from '@/lib/session-user';
import {
  marketplaceErrorResponse,
  resolveMarketplaceRouteContext,
} from '../_lib';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export const DELETE = cloudRoute(
  'plugin-marketplaces/[id]',
  async (request: Request, routeContext: RouteContext) => {
    const context = await resolveMarketplaceRouteContext(request);
    if (context instanceof Response) return context;
    const { id } = await routeContext.params;
    if (!isUuid(id)) return jsonError(404, 'Plugin marketplace not found');
    const params = new URL(request.url).searchParams;
    const stagedOnly = params.get('staged') === '1';
    const generationParam = params.get('generation');
    const expectedSyncGeneration =
      generationParam !== null && /^\d{1,9}$/.test(generationParam)
        ? Number(generationParam)
        : undefined;
    try {
      const deleted = await deleteOwnedPluginMarketplace(context.user, id, {
        onlyIfStaged: stagedOnly,
        ...(expectedSyncGeneration === undefined
          ? {}
          : { expectedSyncGeneration }),
      });
      return Response.json({ deleted });
    } catch (error) {
      const response = marketplaceErrorResponse(error);
      if (response !== null) return response;
      throw error;
    }
  },
);
