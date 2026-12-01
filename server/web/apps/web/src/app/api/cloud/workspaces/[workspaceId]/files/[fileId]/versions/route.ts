import { workspaceFilesEnabled } from '@/lib/cloud/workspace-files-capability';
import { uploadCloudWorkspaceFile } from '@/lib/cloud/cloud-workspace-files';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { workspaceFileErrorResponse } from '../../route';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
interface RouteContext {
  params: Promise<{ workspaceId: string; fileId: string }>;
}
export const POST = cloudRoute(
  'workspaces/[workspaceId]/files/[fileId]/versions',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    if (!workspaceFilesEnabled()) return jsonError(404, 'not found');
    const { workspaceId, fileId } = await context.params;
    try {
      const query = new URL(request.url).searchParams;
      return Response.json(
        await uploadCloudWorkspaceFile({
          userId: auth.user.id,
          workspaceId,
          request,
          replaceFileId: fileId,
          operationId: query.get('operationId') ?? '',
          expectedVersionId: query.get('expectedVersionId') ?? undefined,
        }),
        { status: 201 },
      );
    } catch (error) {
      return workspaceFileErrorResponse(error);
    }
  },
);
