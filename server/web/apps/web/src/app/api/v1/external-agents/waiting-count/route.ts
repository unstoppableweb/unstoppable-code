import { v1Route } from '@/lib/observability/api-route';
import {
  authorizeExternalAgentsRequest,
  externalAgentsNoStoreRoute,
  externalAgentsResultResponse,
} from '@/lib/external-agents/http';
import { countExternalAgentWaitingActions } from '@/lib/external-agents/pending-actions';

export const dynamic = 'force-dynamic';

export const GET = externalAgentsNoStoreRoute(
  v1Route(
    'external-agents/waiting-count',
    async (request: Request): Promise<Response> => {
      const auth = await authorizeExternalAgentsRequest(request);
      if (!auth.ok) return auth.response;

      return externalAgentsResultResponse(
        await countExternalAgentWaitingActions({ user: auth.user }),
      );
    },
  ),
);
