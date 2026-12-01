import { v1Route } from '@/lib/observability/api-route';
import {
  getExternalAgentConnection,
  removeExternalAgentConnection,
} from '@/lib/external-agents/service';
import {
  authorizeExternalAgentsRequest,
  externalAgentsNoStoreRoute,
  externalAgentsResultResponse,
} from '@/lib/external-agents/http';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ connectionId: string }>;
}

export const GET = externalAgentsNoStoreRoute(
  v1Route(
    'external-agents/connections/[connectionId]',
    async (request: Request, { params }: Context): Promise<Response> => {
      const auth = await authorizeExternalAgentsRequest(request);
      if (!auth.ok) return auth.response;

      const { connectionId } = await params;
      return externalAgentsResultResponse(
        await getExternalAgentConnection({
          user: auth.user,
          connectionId,
        }),
      );
    },
  ),
);

export const DELETE = externalAgentsNoStoreRoute(
  v1Route(
    'external-agents/connections/[connectionId]',
    async (request: Request, { params }: Context): Promise<Response> => {
      const auth = await authorizeExternalAgentsRequest(request);
      if (!auth.ok) return auth.response;

      const { connectionId } = await params;
      const result = await removeExternalAgentConnection({
        user: auth.user,
        connectionId,
      });
      if (!result.ok) return externalAgentsResultResponse(result);

      return new Response(null, { status: 204 });
    },
  ),
);
