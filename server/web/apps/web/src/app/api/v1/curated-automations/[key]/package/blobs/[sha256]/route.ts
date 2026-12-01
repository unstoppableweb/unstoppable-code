import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRequest } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { requirePipelinePackageVersion } from '@/lib/pipelines/pipeline-package-auth';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import { getCuratedAutomationPackageBlob } from '@/lib/pipelines/pipeline-package-service';

interface Context {
  params: Promise<{ key: string; sha256: string }>;
}

export const GET = v1Route(
  'curated-automations/[key]/package/blobs/[sha256]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const brand = await requireBrandForRequest(request);
    if (brand instanceof Response) return brand;
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) {
      return Response.json({ error: auth.error }, { status: auth.status });
    }
    const upgrade = requirePipelinePackageVersion(request);
    if (upgrade) return upgrade;
    const { key, sha256 } = await params;
    try {
      const digest = new URL(request.url).searchParams.get(
        'expectedPackageDigest',
      );
      const content = await getCuratedAutomationPackageBlob(
        brand.id,
        key,
        digest,
        sha256,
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
