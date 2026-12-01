import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';
import { requirePipelinePackageVersion } from '@/lib/pipelines/pipeline-package-auth';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import { getCollectionPackageBlobForUser } from '@/lib/pipelines/pipeline-package-service';

interface Context {
  params: Promise<{ collectionId: string; sha256: string }>;
}

export const GET = v1Route(
  'collections/[collectionId]/package/blobs/[sha256]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const upgrade = requirePipelinePackageVersion(request);
    if (upgrade) return upgrade;
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok)
      return Response.json({ error: auth.error }, { status: auth.status });
    const { collectionId, sha256 } = await params;
    try {
      const content = await getCollectionPackageBlobForUser(
        auth.user,
        collectionId,
        new URL(request.url).searchParams.get('expectedPackageDigest'),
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
