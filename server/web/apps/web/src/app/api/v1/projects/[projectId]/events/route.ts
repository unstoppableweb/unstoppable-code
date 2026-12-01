import { parseCloudProjectEventCursor } from '@canopy/protocol/memory-sync';
import { v1Route } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/tracked-workspaces/bearer-support';
import {
  projectIdentityRead,
  requireProjectIdentityApiUser,
} from '@/lib/tracked-workspaces/project-identity/route-support';
import { listCloudProjectEvents } from '@/lib/tracked-workspaces/project-identity/service';

interface RouteContext {
  params: Promise<{ projectId: string }>;
}

/**
 * A cloud project's lifecycle events after the opaque `?after=` cursor,
 * oldest first; without `after`, from its first event.
 */
export const GET = v1Route(
  'projects/[projectId]/events',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const auth = await requireProjectIdentityApiUser(request, 'read');
    if (!auth.ok) return auth.response;
    const query = new URL(request.url).searchParams;
    const afterText = query.get('after');
    const after =
      afterText === null ? null : parseCloudProjectEventCursor(afterText);
    if (afterText !== null && after === null)
      return jsonError(400, 'Invalid event cursor');
    const limitText = query.get('limit');
    if (limitText !== null && !/^[1-9][0-9]{0,2}$/.test(limitText))
      return jsonError(400, 'limit must be 1 to 100');
    const { projectId } = await context.params;
    return projectIdentityRead(() =>
      listCloudProjectEvents(
        auth.user,
        projectId,
        after,
        limitText === null ? undefined : Number(limitText),
      ),
    );
  },
);
