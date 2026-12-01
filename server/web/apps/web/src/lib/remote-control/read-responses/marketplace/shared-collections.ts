import { listSharedCollections } from '@/lib/collections/collection-service';
import { sharedMarketplaceAccountRoute } from '@/lib/remote-control/shared-marketplace-route';

/**
 * `GET /api/account/collections/shared`. The route handler and the server-rendered first
 * screen share this responder, so the read has one authorization path and one
 * reader.
 */
export function respondSharedCollections(request: Request): Promise<Response> {
  return sharedMarketplaceAccountRoute(request, 'collection', (user) =>
    listSharedCollections(user, new URL(request.url).searchParams),
  );
}
