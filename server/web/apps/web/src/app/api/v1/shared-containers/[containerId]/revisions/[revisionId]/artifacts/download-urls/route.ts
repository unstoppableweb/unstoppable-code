import { v1Route } from '@/lib/observability/api-route';
import { parseJsonBody } from '@/lib/teams/route-support';
import { MAX_SHARED_CONTAINER_DOWNLOAD_URLS_REQUEST_BYTES } from '@canopy/protocol/shared-containers';
import { createRevisionDownloadUrls } from '@/lib/shared-containers/revision-publish-service';
import {
  parseDownloadUrlsRequest,
  optionalOrganizationId,
} from '@/lib/shared-containers/shared-container-errors';
import {
  authenticateSharedContainerV1,
  sharedContainerErrorResponse,
} from '@/lib/shared-containers/route-auth';

interface Context {
  params: Promise<{ containerId: string; revisionId: string }>;
}
const PRIVATE_RESPONSE_HEADERS = { 'Cache-Control': 'no-store' } as const;
export const POST = v1Route(
  'shared-containers/[containerId]/revisions/[revisionId]/artifacts/download-urls',
  async (request: Request, { params }: Context) => {
    const user = await authenticateSharedContainerV1(request);
    if (user instanceof Response) return user;
    const parsed = await parseJsonBody(request, {
      maxBytes: MAX_SHARED_CONTAINER_DOWNLOAD_URLS_REQUEST_BYTES,
    });
    if (!parsed.ok) return parsed.response;
    try {
      const { containerId, revisionId } = await params;
      const { artifactIds } = parseDownloadUrlsRequest(parsed.body);
      return Response.json(
        await createRevisionDownloadUrls(
          user,
          optionalOrganizationId(request),
          containerId,
          revisionId,
          artifactIds,
        ),
        { headers: PRIVATE_RESPONSE_HEADERS },
      );
    } catch (error) {
      return sharedContainerErrorResponse(error);
    }
  },
);
