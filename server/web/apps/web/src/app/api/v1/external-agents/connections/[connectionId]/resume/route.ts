import { v1Route } from '@/lib/observability/api-route';
import { externalAgentRevisionSchema } from '@canopy/protocol/external-agents';
import { resumeExternalAgentConnection } from '@/lib/external-agents/service';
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

export const POST = externalAgentsNoStoreRoute(
  v1Route(
    'external-agents/connections/[connectionId]/resume',
    async (request: Request, { params }: Context): Promise<Response> => {
      const auth = await authorizeExternalAgentsRequest(request);
      if (!auth.ok) return auth.response;

      const parsed = await readExternalAgentsJson(
        request,
        externalAgentRevisionSchema,
      );
      if (!parsed.ok) return parsed.response;

      const { connectionId } = await params;
      return externalAgentsResultResponse(
        await resumeExternalAgentConnection({
          user: auth.user,
          connectionId,
          revision: parsed.value.revision,
        }),
      );
    },
  ),
);
