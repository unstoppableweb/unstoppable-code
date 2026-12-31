import { listSharedPlugins } from '@/lib/plugins/shared-plugin-service';
import { sharedMarketplaceAccountRoute } from '@/lib/remote-control/shared-marketplace-route';

export function respondSharedPlugins(request: Request): Promise<Response> {
  return sharedMarketplaceAccountRoute(request, async (user) => ({
    data: await listSharedPlugins(user, new URL(request.url).searchParams),
  }));
}
