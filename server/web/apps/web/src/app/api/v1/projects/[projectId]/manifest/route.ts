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

/** A cloud project's repository manifest and portable config (CAN-5189). */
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

/** Replace a Personal project's manifest, compare-and-set on its revision. */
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
