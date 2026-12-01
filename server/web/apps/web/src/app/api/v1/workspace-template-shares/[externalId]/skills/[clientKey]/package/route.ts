import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';
import {
  requirePipelinePackageVersion,
  requiredPipelinePackageClientVersion,
} from '@/lib/pipelines/pipeline-package-auth';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import { getBlueprintSkillPackageForUser } from '@/lib/pipelines/pipeline-package-service';

interface Context {
  params: Promise<{ externalId: string; clientKey: string }>;
}

export const GET = v1Route(
  'workspace-template-shares/[externalId]/skills/[clientKey]/package',
  async (request: Request, { params }: Context): Promise<Response> => {
    const upgrade = requirePipelinePackageVersion(request);
    if (upgrade) return upgrade;
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok)
      return Response.json({ error: auth.error }, { status: auth.status });
    const { externalId, clientKey } = await params;
    try {
      const download = await getBlueprintSkillPackageForUser(
        auth.user,
        externalId,
        clientKey,
        new URL(request.url).searchParams.get('expectedPackageDigest'),
      );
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
