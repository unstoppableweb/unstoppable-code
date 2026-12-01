import { accountRoute } from '@/lib/observability/api-route';
import { sharedMarketplaceAccountRoute } from '@/lib/remote-control/shared-marketplace-route';
import {
  deleteSharedCollection,
  getSharedCollection,
  serializeCollectionError,
} from '@/lib/collections/collection-service';
import { isUuid } from '@/lib/uuid';

interface Context {
  params: Promise<{ id: string }>;
}

export const GET = accountRoute(
  'account/collections/shared/[id]',
  async (request: Request, { params }: Context): Promise<Response> =>
    sharedMarketplaceAccountRoute(
      request,
      'collection',
      async (user) => {
        const { id } = await params;
        if (!isUuid(id))
          return Response.json(
            { error: 'A valid share id is required' },
            { status: 400 },
          );
        return getSharedCollection(user, id);
      },
      { serializeError: serializeCollectionError },
    ),
);

export const DELETE = accountRoute(
  'account/collections/shared/[id]',
  async (request: Request, { params }: Context): Promise<Response> =>
    sharedMarketplaceAccountRoute(
      request,
      'collection',
      async (user) => {
        const { id } = await params;
        if (!isUuid(id))
          return Response.json(
            { error: 'A valid share id is required' },
            { status: 400 },
          );
        await deleteSharedCollection(user, id);
        return new Response(null, { status: 204 });
      },
      { mutation: true, serializeError: serializeCollectionError },
    ),
);
