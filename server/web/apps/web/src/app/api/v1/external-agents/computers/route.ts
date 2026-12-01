import { v1Route } from '@/lib/observability/api-route';
import {
  authorizeComputersRequest,
  listHostedComputers,
} from '@/lib/external-agents/computers';
import {
  externalAgentsJsonResponse,
  externalAgentsNoStoreRoute,
} from '@/lib/external-agents/http';
import { getHostedRemoteRuntime } from '@/lib/mcp-server/remotes/direct/runtime';

export const dynamic = 'force-dynamic';

/** The account's computers for hosted agents (CAN-5985). */
export const GET = externalAgentsNoStoreRoute(
  v1Route(
    'external-agents/computers',
    async (request: Request): Promise<Response> => {
      const auth = await authorizeComputersRequest(request, { write: false });
      if (!auth.ok) return auth.response;
      return externalAgentsJsonResponse(
        await listHostedComputers(auth.user, getHostedRemoteRuntime()),
      );
    },
  ),
);
