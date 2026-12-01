import { v1Route } from '@/lib/observability/api-route';
import {
  requireProjectIdentityApiUser,
  withProjectIdentityBody,
} from '@/lib/tracked-workspaces/project-identity/route-support';
import { applyPersonalProjectLifecycle } from '@/lib/tracked-workspaces/project-identity/service';

interface RouteContext {
  params: Promise<{ projectId: string }>;
}

/** Archive, restore or delete one of the caller's Personal projects. */
export const POST = v1Route(
  'projects/[projectId]/lifecycle',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const auth = await requireProjectIdentityApiUser(request, 'write');
    if (!auth.ok) return auth.response;
    const { projectId } = await context.params;
    return withProjectIdentityBody(request, (body) =>
      applyPersonalProjectLifecycle(auth.user, projectId, body),
    );
  },
);
