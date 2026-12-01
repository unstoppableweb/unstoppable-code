import { v1Route } from '@/lib/observability/api-route';
import {
  requireProjectIdentityApiUser,
  withProjectIdentityBody,
} from '@/lib/tracked-workspaces/project-identity/route-support';
import { matchCloudProject } from '@/lib/tracked-workspaces/project-identity/service';

/** Match a local workspace's repositories to a cloud project (CAN-5189). */
export const POST = v1Route(
  'projects/personal/match',
  async (request: Request): Promise<Response> => {
    const auth = await requireProjectIdentityApiUser(request, 'read');
    if (!auth.ok) return auth.response;
    return withProjectIdentityBody(request, (body) =>
      matchCloudProject(auth.user, body),
    );
  },
);
