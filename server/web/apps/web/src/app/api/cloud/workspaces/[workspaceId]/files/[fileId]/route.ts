import { workspaceFilesEnabled } from '@/lib/cloud/workspace-files-capability';
import { removeCloudWorkspaceFile } from '@/lib/cloud/cloud-workspace-files';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { workspaceFileErrorResponse } from '../route';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
interface RouteContext {
  params: Promise<{ workspaceId: string; fileId: string }>;
}
export const DELETE = cloudRoute(
  'workspaces/[workspaceId]/files/[fileId]',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    if (!workspaceFilesEnabled()) return jsonError(404, 'not found');
    const { workspaceId, fileId } = await context.params;
    try {
      await removeCloudWorkspaceFile({
        userId: auth.user.id,
        workspaceId,
        fileId,
      });
      return new Response(null, { status: 204 });
    } catch (error) {
      return workspaceFileErrorResponse(error);
    }
  },
);
