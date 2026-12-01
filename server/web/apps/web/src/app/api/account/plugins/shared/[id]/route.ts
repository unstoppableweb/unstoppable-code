import { accountRoute } from '@/lib/observability/api-route';
import { sharedMarketplaceAccountRoute } from '@/lib/remote-control/shared-marketplace-route';
import {
  deleteSharedPlugin,
  serializeSharedPluginError,
} from '@/lib/plugins/shared-plugin-service';
import { isUuid } from '@/lib/uuid';

interface Context {
  params: Promise<{ id: string }>;
}

export const DELETE = accountRoute(
  'account/plugins/shared/[id]',
  async (request: Request, { params }: Context): Promise<Response> =>
    sharedMarketplaceAccountRoute(
      request,
      'plugin',
      async (user) => {
        const { id } = await params;
        if (!isUuid(id))
          return Response.json(
            { error: 'A valid share id is required' },
            { status: 400 },
          );
        await deleteSharedPlugin(user, id);
        return new Response(null, { status: 204 });
      },
      { mutation: true, serializeError: serializeSharedPluginError },
    ),
);
