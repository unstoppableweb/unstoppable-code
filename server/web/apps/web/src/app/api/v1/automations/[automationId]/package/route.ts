import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';
import {
  requirePipelinePackageVersion,
  requiredPipelinePackageClientVersion,
} from '@/lib/pipelines/pipeline-package-auth';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import { getAutomationPackageForUser } from '@/lib/pipelines/pipeline-package-service';

interface Context {
  params: Promise<{ automationId: string }>;
}

export const GET = v1Route(
  'automations/[automationId]/package',
  async (request: Request, { params }: Context): Promise<Response> => {
    const upgrade = requirePipelinePackageVersion(request);
    if (upgrade) return upgrade;
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok)
      return Response.json({ error: auth.error }, { status: auth.status });
    const { automationId } = await params;
    try {
      const download = await getAutomationPackageForUser(
        auth.user,
        automationId,
      );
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
