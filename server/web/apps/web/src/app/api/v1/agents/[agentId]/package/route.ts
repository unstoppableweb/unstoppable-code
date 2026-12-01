import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';
import {
  requirePipelinePackageVersion,
  requiredPipelinePackageClientVersion,
} from '@/lib/pipelines/pipeline-package-auth';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import { getAgentPackageForUser } from '@/lib/pipelines/pipeline-package-service';

interface Context {
  params: Promise<{ agentId: string }>;
}

export const GET = v1Route(
  'agents/[agentId]/package',
  async (request: Request, { params }: Context): Promise<Response> => {
    const upgrade = requirePipelinePackageVersion(request);
    if (upgrade) return upgrade;
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok)
      return Response.json({ error: auth.error }, { status: auth.status });
    const { agentId } = await params;
    try {
      const expectedDigest = new URL(request.url).searchParams.get(
        'expectedPackageDigest',
      );
      const download = await getAgentPackageForUser(
        auth.user,
        agentId,
        expectedDigest,
      );
      const featureUpgrade = requirePipelinePackageVersion(
        request,
        requiredPipelinePackageClientVersion(download.manifest),
      );
      return (
        featureUpgrade ??
        Response.json(download, { headers: { 'Cache-Control': 'no-store' } })
      );
    } catch (error) {
      const response = pipelinePackageRouteError(error);
      if (response) return response;
      throw error;
    }
  },
);
