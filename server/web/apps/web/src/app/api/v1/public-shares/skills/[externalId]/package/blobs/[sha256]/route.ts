import { getBrandForCurrentRequest } from '@/lib/brand';
import { getMarketplaceSkillBlob } from '@/lib/plugin-marketplaces/marketplace-skills';
import { v1Route } from '@/lib/observability/api-route';
import { requirePipelinePackageVersion } from '@/lib/pipelines/pipeline-package-auth';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import { getPublicSkillPackageBlob } from '@/lib/pipelines/pipeline-package-service';

interface Context {
  params: Promise<{ externalId: string; sha256: string }>;
}

export const GET = v1Route(
  'public-shares/skills/[externalId]/package/blobs/[sha256]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const upgrade = requirePipelinePackageVersion(request);
    if (upgrade) return upgrade;
    const { externalId, sha256 } = await params;
    try {
      const digest = new URL(request.url).searchParams.get(
        'expectedPackageDigest',
      );
      const brand = await getBrandForCurrentRequest();
      const publisher = await getMarketplaceSkillBlob(
        brand.id,
        externalId,
        digest,
        sha256,
      );
      if (publisher) {
        const publisherUpgrade = requirePipelinePackageVersion(request, 3);
        if (publisherUpgrade) return publisherUpgrade;
      }
      const content =
        publisher ??
        (await getPublicSkillPackageBlob(externalId, digest, sha256));
      if (!content)
        return Response.json(
          { error: 'Skill package blob not found' },
          { status: 404 },
        );
      return new Response(Buffer.from(content), {
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(content.byteLength),
        },
      });
    } catch (error) {
      const response = pipelinePackageRouteError(error);
      if (response) return response;
      throw error;
    }
  },
);
