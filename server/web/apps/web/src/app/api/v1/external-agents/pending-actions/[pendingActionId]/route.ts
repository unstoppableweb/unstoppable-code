import { v1Route } from '@/lib/observability/api-route';
import { isCanonicalUuid } from '@/lib/oauth-server/contract';
import {
  authorizeExternalAgentsRequest,
  externalAgentsNoStoreRoute,
  externalAgentsResultResponse,
} from '@/lib/external-agents/http';
import { readExternalAgentPendingActionForBrowser } from '@/lib/external-agents/pending-actions';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ pendingActionId: string }>;
}

export const GET = externalAgentsNoStoreRoute(
  v1Route(
    'external-agents/pending-actions/[pendingActionId]',
    async (request: Request, { params }: Context): Promise<Response> => {
      const auth = await authorizeExternalAgentsRequest(request);
      if (!auth.ok) return auth.response;

      const { pendingActionId } = await params;
      if (!isCanonicalUuid(pendingActionId)) {
        return externalAgentsResultResponse({ ok: false, error: 'not_found' });
      }
      return externalAgentsResultResponse(
        await readExternalAgentPendingActionForBrowser({
          user: auth.user,
          pendingActionId,
        }),
      );
    },
  ),
);
