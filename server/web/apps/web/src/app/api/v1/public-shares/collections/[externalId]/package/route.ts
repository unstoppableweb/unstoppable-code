import { v1Route } from '@/lib/observability/api-route';
import {
  requirePipelinePackageVersion,
  requiredPipelinePackageClientVersion,
} from '@/lib/pipelines/pipeline-package-auth';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import { getPublicCollectionPackage } from '@/lib/pipelines/pipeline-package-service';

interface Context {
  params: Promise<{ externalId: string }>;
}

export const GET = v1Route(
  'public-shares/collections/[externalId]/package',
  async (request: Request, { params }: Context): Promise<Response> => {
    const upgrade = requirePipelinePackageVersion(request);
    if (upgrade) return upgrade;
    const { externalId } = await params;
    try {
      const digest = new URL(request.url).searchParams.get(
        'expectedPackageDigest',
      );
      const download = await getPublicCollectionPackage(externalId, digest);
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
