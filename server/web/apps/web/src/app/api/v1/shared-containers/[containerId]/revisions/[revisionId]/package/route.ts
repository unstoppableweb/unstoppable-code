import { v1Route } from '@/lib/observability/api-route';
import {
  requirePipelinePackageVersion,
  requiredPipelinePackageClientVersion,
} from '@/lib/pipelines/pipeline-package-auth';
import { getSharedContainerRevisionPackage } from '@/lib/shared-containers/revision-package-service';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';
import { optionalOrganizationId } from '@/lib/shared-containers/shared-container-errors';

interface Context {
  params: Promise<{ containerId: string; revisionId: string }>;
}

export const GET = v1Route(
  'shared-containers/[containerId]/revisions/[revisionId]/package',
  async (request: Request, { params }: Context) => {
    const response = await respond(request, { params });
    response.headers.set('Cache-Control', 'no-store');
    return response;
  },
);

async function respond(
  request: Request,
  { params }: Context,
): Promise<Response> {
  const user = await authenticateSharedContainerV1(request);
  if (user instanceof Response) return user;
  try {
    const { containerId, revisionId } = await params;
    const download = await getSharedContainerRevisionPackage(user, {
      containerId,
      revisionId,
      organizationId: optionalOrganizationId(request),
      expectedDigest: new URL(request.url).searchParams.get(
        'expectedPackageDigest',
      ),
    });
    const upgrade = requirePipelinePackageVersion(
      request,
      requiredPipelinePackageClientVersion(download.manifest),
    );
    if (upgrade) return upgrade;
    return Response.json(download);
  } catch (error) {
    return sharedContainerErrorResponse(error);
  }
}
