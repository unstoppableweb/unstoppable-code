import { getBrandForCurrentRequest } from '@/lib/brand';
import { getMarketplaceSkillPackage } from '@/lib/plugin-marketplaces/marketplace-skills';
import { v1Route } from '@/lib/observability/api-route';
import {
  requirePipelinePackageVersion,
  requiredPipelinePackageClientVersion,
} from '@/lib/pipelines/pipeline-package-auth';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import { getPublicSkillPackage } from '@/lib/pipelines/pipeline-package-service';

interface Context {
  params: Promise<{ externalId: string }>;
}

export const GET = v1Route(
  'public-shares/skills/[externalId]/package',
  async (request: Request, { params }: Context): Promise<Response> => {
    const upgrade = requirePipelinePackageVersion(request);
    if (upgrade) return upgrade;
    const { externalId } = await params;
    try {
      const digest = new URL(request.url).searchParams.get(
        'expectedPackageDigest',
      );
      const brand = await getBrandForCurrentRequest();
      const publisher = await getMarketplaceSkillPackage(
        brand.id,
        externalId,
        digest,
      );
      const download = publisher
        ? { digest: publisher.digest, manifest: publisher.manifest }
        : await getPublicSkillPackage(externalId, digest);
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
