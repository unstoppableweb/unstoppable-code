import { v1Route } from '@/lib/observability/api-route';
import {
  requirePipelinePackageVersion,
  requiredPipelinePackageClientVersion,
} from '@/lib/pipelines/pipeline-package-auth';
import { getSharedContainerRevisionPackageBlob } from '@/lib/shared-containers/revision-package-service';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';
import { optionalOrganizationId } from '@/lib/shared-containers/shared-container-errors';

interface Context {
  params: Promise<{ containerId: string; revisionId: string; sha256: string }>;
}

export const GET = v1Route(
  'shared-containers/[containerId]/revisions/[revisionId]/package/blobs/[sha256]',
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
    const { containerId, revisionId, sha256 } = await params;
    const download = await getSharedContainerRevisionPackageBlob(
      user,
      {
        containerId,
        revisionId,
        organizationId: optionalOrganizationId(request),
        expectedDigest: new URL(request.url).searchParams.get(
          'expectedPackageDigest',
        ),
      },
      sha256,
      (manifest) =>
        requirePipelinePackageVersion(
          request,
          requiredPipelinePackageClientVersion(manifest),
        ),
    );
    if (download.status === 'refused') return download.refusal;
    return new Response(new Uint8Array(download.content), {
      headers: { 'Content-Type': 'application/octet-stream' },
    });
  } catch (error) {
    return sharedContainerErrorResponse(error);
  }
}
