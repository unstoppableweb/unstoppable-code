import { agentReaderVersion } from '@/lib/agents/agent-parser';
import { getPublicAgentShare } from '@/lib/agents/agent-service';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { readPipelinePackageClientVersion } from '@/lib/pipelines/pipeline-package-auth';

interface Context {
  params: Promise<{ brandNamespace: string; externalId: string }>;
}

const NO_STORE = { 'Cache-Control': 'private, no-store' };

export const GET = v1Route(
  '[brandNamespace]/public-shares/agents/[externalId]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;

    const { externalId } = await params;
    const share = await getPublicAgentShare(externalId, {
      clientPackageVersion: readPipelinePackageClientVersion(request),
      readerVersion: agentReaderVersion(request),
    });
    if (!share) {
      return Response.json(
        { error: 'Share not found' },
        { status: 404, headers: NO_STORE },
      );
    }
    return Response.json(share, { headers: NO_STORE });
  },
);
