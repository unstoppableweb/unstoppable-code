import { v1Route } from '@/lib/observability/api-route';
import { externalAgentAccessUpdateSchema } from '@canopy/protocol/external-agents';
import { updateExternalAgentAccess } from '@/lib/external-agents/service';
import {
  authorizeExternalAgentsRequest,
  externalAgentsNoStoreRoute,
  externalAgentsResultResponse,
  readExternalAgentsJson,
} from '@/lib/external-agents/http';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ connectionId: string }>;
}

export const PUT = externalAgentsNoStoreRoute(
  v1Route(
    'external-agents/connections/[connectionId]/access',
    async (request: Request, { params }: Context): Promise<Response> => {
      const auth = await authorizeExternalAgentsRequest(request);
      if (!auth.ok) return auth.response;

      const parsed = await readExternalAgentsJson(
        request,
        externalAgentAccessUpdateSchema,
      );
      if (!parsed.ok) return parsed.response;

      const { connectionId } = await params;
      return externalAgentsResultResponse(
        await updateExternalAgentAccess({
          user: auth.user,
          connectionId,
          update: parsed.value,
        }),
      );
    },
  ),
);
