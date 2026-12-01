import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  CloudNotFoundError,
  reorderWorkspaces,
} from '@/lib/cloud/cloud-service';
import { readJsonObjectBody } from '@/lib/cloud/request-body';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export const POST = cloudRoute(
  'workspaces/reorder',
  async (request: Request) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!auth.ok) return auth.response;

    const parsed = await readJsonObjectBody(request);
    if (!parsed.ok) return parsed.response;

    const { activeWorkspaceId, overWorkspaceId } = parsed.body;
    if (!isNonEmptyString(activeWorkspaceId)) {
      return jsonError(400, 'activeWorkspaceId is required');
    }
    if (!isNonEmptyString(overWorkspaceId)) {
      return jsonError(400, 'overWorkspaceId is required');
    }

    try {
      await reorderWorkspaces(auth.user.id, activeWorkspaceId, overWorkspaceId);
      return Response.json({ reordered: true });
    } catch (error) {
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, 'workspace not found');
      }
      throw error;
    }
  },
);
