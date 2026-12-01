import { accountRoute } from '@/lib/observability/api-route';
import { parseJsonBody } from '@/lib/teams/route-support';
import { MAX_SHARED_CONTAINER_STAGE_REQUEST_BYTES } from '@canopy/protocol/shared-containers';
import { stageSharedContainerRevision } from '@/lib/shared-containers/revision-publish-service';
import { parseStageRevisionRequest } from '@/lib/shared-containers/shared-container-errors';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import {
  authenticateSharedContainerAccount,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ containerId: string }>;
}
const PRIVATE_RESPONSE_HEADERS = { 'Cache-Control': 'no-store' } as const;
export const maxDuration = 300;
export const POST = accountRoute(
  'shared-containers/[containerId]/revisions/stage',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerAccount(request);
    if (user instanceof Response) return user;
    const parsed = await parseJsonBody(request, {
      maxBytes: MAX_SHARED_CONTAINER_STAGE_REQUEST_BYTES,
    });
    if (!parsed.ok) return parsed.response;
    try {
      const { containerId } = await params;
      return Response.json(
        await stageSharedContainerRevision(
          user,
          containerId,
          parseStageRevisionRequest(parsed.body),
        ),
        { status: 201, headers: PRIVATE_RESPONSE_HEADERS },
      );
    } catch (error) {
      const packageError = pipelinePackageRouteError(error);
      if (packageError) return packageError;
      return sharedContainerErrorResponse(error);
    }
  },
);
