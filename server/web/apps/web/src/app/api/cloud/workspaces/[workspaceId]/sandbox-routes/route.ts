import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  CloudNotFoundError,
  getWorkspaceSandboxRoutes,
} from '@/lib/cloud/cloud-service';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ workspaceId: string }>;
}

export const GET = cloudRoute(
  'workspaces/[workspaceId]/sandbox-routes',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { workspaceId } = await context.params;

    try {
      const sandboxRoutes = await getWorkspaceSandboxRoutes(
        auth.user.id,
        workspaceId,
      );
      return Response.json({ sandboxRoutes });
    } catch (error) {
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, 'workspace not found');
      }
      throw error;
    }
  },
);
