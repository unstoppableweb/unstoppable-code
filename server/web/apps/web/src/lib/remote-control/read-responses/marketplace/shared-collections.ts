import { listSharedCollections } from '@/lib/collections/collection-service';
import { sharedMarketplaceAccountRoute } from '@/lib/remote-control/shared-marketplace-route';

export function respondSharedCollections(request: Request): Promise<Response> {
  return sharedMarketplaceAccountRoute(request, (user) =>
    listSharedCollections(user, new URL(request.url).searchParams),
  );
}
