import { v1Route } from '@/lib/observability/api-route';
import {
  projectIdentityRead,
  requireProjectIdentityApiUser,
  withProjectIdentityBody,
} from '@/lib/tracked-workspaces/project-identity/route-support';
import {
  getCloudProjectManifest,
  updateCloudProjectManifest,
} from '@/lib/tracked-workspaces/project-identity/service';

interface RouteContext {
  params: Promise<{ projectId: string }>;
}

export const GET = v1Route(
  'projects/[projectId]/manifest',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const auth = await requireProjectIdentityApiUser(request, 'read');
    if (!auth.ok) return auth.response;
    const { projectId } = await context.params;
    return projectIdentityRead(() =>
      getCloudProjectManifest(auth.user, projectId),
    );
  },
);

export const PUT = v1Route(
  'projects/[projectId]/manifest',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const auth = await requireProjectIdentityApiUser(request, 'write');
    if (!auth.ok) return auth.response;
    const { projectId } = await context.params;
    return withProjectIdentityBody(request, (body) =>
      updateCloudProjectManifest(auth.user, projectId, body),
    );
  },
);
