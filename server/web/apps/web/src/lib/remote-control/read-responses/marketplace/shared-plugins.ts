import { listSharedPlugins } from '@/lib/plugins/shared-plugin-service';
import { sharedMarketplaceAccountRoute } from '@/lib/remote-control/shared-marketplace-route';

/**
 * `GET /api/account/plugins/shared`. The route handler and the server-rendered first
 * screen share this responder, so the read has one authorization path and one
 * reader.
 */
export function respondSharedPlugins(request: Request): Promise<Response> {
  return sharedMarketplaceAccountRoute(request, 'plugin', async (user) => ({
    data: await listSharedPlugins(user, new URL(request.url).searchParams),
  }));
}
