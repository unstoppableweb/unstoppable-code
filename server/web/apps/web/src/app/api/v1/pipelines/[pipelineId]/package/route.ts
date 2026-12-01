import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';
import {
  requirePipelinePackageVersion,
  requiredPipelinePackageClientVersion,
} from '@/lib/pipelines/pipeline-package-auth';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import { getPipelinePackageForUser } from '@/lib/pipelines/pipeline-package-service';

interface Context {
  params: Promise<{ pipelineId: string }>;
}

export const GET = v1Route(
  'pipelines/[pipelineId]/package',
  async (request: Request, { params }: Context): Promise<Response> => {
    const upgrade = requirePipelinePackageVersion(request);
    if (upgrade) return upgrade;
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok)
      return Response.json({ error: auth.error }, { status: auth.status });
    const { pipelineId } = await params;
    try {
      const download = await getPipelinePackageForUser(auth.user, pipelineId);
      const featureUpgrade = requirePipelinePackageVersion(
        request,
        requiredPipelinePackageClientVersion(download.manifest),
      );
      if (featureUpgrade) return featureUpgrade;
      return Response.json(download, {
        headers: { 'Cache-Control': 'no-store' },
      });
    } catch (error) {
      const response = pipelinePackageRouteError(error);
      if (response) return response;
      throw error;
    }
  },
);
