import { v1Route } from '@/lib/observability/api-route';
import { authorizeComputersRequest } from '@/lib/external-agents/computers';
import {
  externalAgentsJsonResponse,
  externalAgentsNoStoreRoute,
} from '@/lib/external-agents/http';
import { removeHostedComputer } from '@/lib/mcp-server/remotes/direct/hosted-removal';
import { getHostedRemoteRuntime } from '@/lib/mcp-server/remotes/direct/runtime';
import { isCanonicalUuid } from '@/lib/oauth-server/contract';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ remoteId: string }>;
}

/**
 * Removes a computer from hosted agents (CAN-5985). Answers `pending` until
 * the computer confirms it forgot the root.
 */
export const POST = externalAgentsNoStoreRoute(
  v1Route(
    'external-agents/computers/[remoteId]/remove',
    async (request: Request, { params }: Context): Promise<Response> => {
      const auth = await authorizeComputersRequest(request, { write: true });
      if (!auth.ok) return auth.response;
      const { remoteId } = await params;
      if (!isCanonicalUuid(remoteId))
        return externalAgentsJsonResponse({ error: 'not_found' }, 404);
      const runtime = getHostedRemoteRuntime();
      const result = await removeHostedComputer(auth.user, remoteId, {
        revoker: runtime.revoker,
        closePooled: runtime.pool.closeTarget,
      });
      return result.status === 'not_found'
        ? externalAgentsJsonResponse({ error: 'not_found' }, 404)
        : externalAgentsJsonResponse(result);
    },
  ),
);
