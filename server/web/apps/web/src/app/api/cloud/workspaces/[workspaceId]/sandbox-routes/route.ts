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

/**
 * Read the live forwarded URLs on one workspace's sandbox (REG-2860) — the
 * Host tab's fetch-on-open. The service owns the degradation rules: host mode
 * off, no sandbox bound, or a Core error all answer 200 with an empty route
 * list (the last with a warning), so a stopped sandbox is a state, not a 500.
 */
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
      // A workspace the caller cannot see is indistinguishable from one that
      // does not exist.
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, 'workspace not found');
      }
      throw error;
    }
  },
);
