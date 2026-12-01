import { v1Route } from '@/lib/observability/api-route';
import { resolveExternalAgentsIdentity } from '@/lib/external-agents/identity';
import { getExternalAgentsOverview } from '@/lib/external-agents/service';
import {
  authorizeExternalAgentsRequest,
  externalAgentsNoStoreRoute,
  externalAgentsJsonResponse,
  externalAgentsResultResponse,
} from '@/lib/external-agents/http';

export const dynamic = 'force-dynamic';

export const GET = externalAgentsNoStoreRoute(
  v1Route('external-agents', async (request: Request): Promise<Response> => {
    const auth = await authorizeExternalAgentsRequest(request);
    if (!auth.ok) return auth.response;

    const identity = await resolveExternalAgentsIdentity(request);
    if (identity === null) {
      return externalAgentsJsonResponse({ error: 'not_found' }, 404);
    }

    return externalAgentsResultResponse(
      await getExternalAgentsOverview({ user: auth.user, identity }),
    );
  }),
);
