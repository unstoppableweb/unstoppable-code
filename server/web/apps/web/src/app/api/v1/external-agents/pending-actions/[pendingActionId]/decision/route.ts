import { externalAgentPendingActionDecisionSchema } from '@canopy/protocol/external-agents';
import { v1Route } from '@/lib/observability/api-route';
import { isCanonicalUuid } from '@/lib/oauth-server/contract';
import {
  authorizeExternalAgentsRequest,
  externalAgentsDecisionCsrfResponse,
  externalAgentsJsonResponse,
  externalAgentsNoStoreRoute,
  externalAgentsResultResponse,
  readExternalAgentsJson,
} from '@/lib/external-agents/http';
import { resolveExternalAgentsIdentity } from '@/lib/external-agents/identity';
import { decideExternalAgentPendingActionForBrowser } from '@/lib/external-agents/pending-actions';
import { getCurrentBrowserSessionRowId } from '@/lib/session-user';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ pendingActionId: string }>;
}

export const POST = externalAgentsNoStoreRoute(
  v1Route(
    'external-agents/pending-actions/[pendingActionId]/decision',
    async (request: Request, { params }: Context): Promise<Response> => {
      const auth = await authorizeExternalAgentsRequest(request);
      if (!auth.ok) return auth.response;

      const identity = await resolveExternalAgentsIdentity(request);
      if (identity === null) {
        return externalAgentsJsonResponse({ error: 'not_found' }, 404);
      }
      const csrfFailure = externalAgentsDecisionCsrfResponse(
        request,
        identity.origin,
      );
      if (csrfFailure !== null) return csrfFailure;

      const { pendingActionId } = await params;
      if (!isCanonicalUuid(pendingActionId)) {
        return externalAgentsJsonResponse({ error: 'not_found' }, 404);
      }

      const parsed = await readExternalAgentsJson(
        request,
        externalAgentPendingActionDecisionSchema,
      );
      if (!parsed.ok) return parsed.response;

      if (parsed.value.pendingActionId !== pendingActionId) {
        return externalAgentsJsonResponse({ error: 'invalid_request' }, 400);
      }

      const sessionId = await getCurrentBrowserSessionRowId(
        request,
        auth.user.id,
      );
      if (sessionId === null) {
        return externalAgentsJsonResponse({ error: 'Unauthorized' }, 401);
      }

      return externalAgentsResultResponse(
        await decideExternalAgentPendingActionForBrowser({
          user: auth.user,
          sessionId,
          pendingActionId,
          decision: parsed.value.decision,
        }),
      );
    },
  ),
);
