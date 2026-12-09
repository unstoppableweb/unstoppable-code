import { accountRoute } from '@/lib/observability/api-route';
import { sharedMarketplaceAccountRoute } from '@/lib/remote-control/shared-marketplace-route';
import { deleteSharedBot, serializeBotError } from '@/lib/bots/bot-service';
import { isUuid } from '@/lib/uuid';

interface Context {
  params: Promise<{ id: string }>;
}

export const DELETE = accountRoute(
  'account/bots/shared/[id]',
  async (request: Request, { params }: Context): Promise<Response> =>
    sharedMarketplaceAccountRoute(
      request,
      async (user) => {
        const { id } = await params;
        if (!isUuid(id))
          return Response.json(
            { error: 'A valid share id is required' },
            { status: 400 },
          );
        await deleteSharedBot(user, id);
        return new Response(null, { status: 204 });
      },
      { mutation: true, serializeError: serializeBotError },
    ),
);
