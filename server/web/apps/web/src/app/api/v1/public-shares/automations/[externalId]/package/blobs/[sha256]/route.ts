import { v1Route } from '@/lib/observability/api-route';
import { requirePipelinePackageVersion } from '@/lib/pipelines/pipeline-package-auth';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import { getPublicAutomationPackageBlob } from '@/lib/pipelines/pipeline-package-service';

interface Context {
  params: Promise<{ externalId: string; sha256: string }>;
}

export const GET = v1Route(
  'public-shares/automations/[externalId]/package/blobs/[sha256]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const upgrade = requirePipelinePackageVersion(request);
    if (upgrade) return upgrade;
    const { externalId, sha256 } = await params;
    try {
      const digest = new URL(request.url).searchParams.get(
        'expectedPackageDigest',
      );
      const content = await getPublicAutomationPackageBlob(
        externalId,
        digest,
        sha256,
      );
      return new Response(Buffer.from(content), {
        headers: {
          'Cache-Control': 'public, max-age=31536000, immutable',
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
