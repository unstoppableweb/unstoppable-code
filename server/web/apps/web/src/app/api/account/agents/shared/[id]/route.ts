import { accountRoute } from '@/lib/observability/api-route';
import { sharedMarketplaceAccountRoute } from '@/lib/remote-control/shared-marketplace-route';
import {
  deleteSharedAgent,
  serializeAgentError,
} from '@/lib/agents/agent-service';
import { isUuid } from '@/lib/uuid';

interface Context {
  params: Promise<{ id: string }>;
}

export const DELETE = accountRoute(
  'account/agents/shared/[id]',
  async (request: Request, { params }: Context): Promise<Response> =>
    sharedMarketplaceAccountRoute(
      request,
      'agent',
      async (user) => {
        const { id } = await params;
        if (!isUuid(id))
          return Response.json(
            { error: 'A valid share id is required' },
            { status: 400 },
          );
        await deleteSharedAgent(user, id);
        return new Response(null, { status: 204 });
      },
      { mutation: true, serializeError: serializeAgentError },
    ),
);
