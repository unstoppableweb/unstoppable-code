import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';
import { requirePipelinePackageVersion } from '@/lib/pipelines/pipeline-package-auth';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import { commitPipelinePackageUpload } from '@/lib/pipelines/pipeline-package-service';
import { schedulePipelinePackageGarbageCollection } from '@/lib/pipelines/pipeline-package-gc';

interface Context {
  params: Promise<{ uploadId: string }>;
}

export const POST = v1Route(
  'pipeline-packages/uploads/[uploadId]/commit',
  async (request: Request, { params }: Context): Promise<Response> => {
    const upgrade = requirePipelinePackageVersion(request);
    if (upgrade) return upgrade;
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok)
      return Response.json({ error: auth.error }, { status: auth.status });
    const { uploadId } = await params;
    try {
      const committed = await commitPipelinePackageUpload(
        auth.user.id,
        uploadId,
      );
      schedulePipelinePackageGarbageCollection();
      return Response.json(committed);
    } catch (error) {
      const response = pipelinePackageRouteError(error);
      if (response) return response;
      throw error;
    }
  },
);
