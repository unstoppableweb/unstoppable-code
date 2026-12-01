import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';
import { requirePipelinePackageVersion } from '@/lib/pipelines/pipeline-package-auth';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import { uploadPipelinePackageBlob } from '@/lib/pipelines/pipeline-package-service';

interface Context {
  params: Promise<{ uploadId: string; sha256: string }>;
}

export const PUT = v1Route(
  'pipeline-packages/uploads/[uploadId]/blobs/[sha256]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const upgrade = requirePipelinePackageVersion(request);
    if (upgrade) return upgrade;
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok)
      return Response.json({ error: auth.error }, { status: auth.status });
    const { uploadId, sha256 } = await params;
    try {
      await uploadPipelinePackageBlob(auth.user.id, uploadId, sha256, request);
      return new Response(null, { status: 204 });
    } catch (error) {
      const response = pipelinePackageRouteError(error);
      if (response) return response;
      throw error;
    }
  },
);
