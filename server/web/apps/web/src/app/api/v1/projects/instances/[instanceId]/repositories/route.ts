import { v1Route } from '@/lib/observability/api-route';
import {
  projectIdentityRead,
  requireProjectIdentityApiUser,
  withProjectIdentityBody,
} from '@/lib/tracked-workspaces/project-identity/route-support';
import {
  getInstanceRepositorySelection,
  updateInstanceRepositorySelection,
} from '@/lib/tracked-workspaces/project-identity/service';

interface RouteContext {
  params: Promise<{ instanceId: string }>;
}

/** This device's repository selection for its project (CAN-5189, D9). */
export const GET = v1Route(
  'projects/instances/[instanceId]/repositories',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const auth = await requireProjectIdentityApiUser(request, 'read');
    if (!auth.ok) return auth.response;
    const { instanceId } = await context.params;
    return projectIdentityRead(() =>
      getInstanceRepositorySelection(auth.user, instanceId),
    );
  },
);

/** Replace the selection, compare-and-set on its revision. */
export const PUT = v1Route(
  'projects/instances/[instanceId]/repositories',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const auth = await requireProjectIdentityApiUser(request, 'write');
    if (!auth.ok) return auth.response;
    const { instanceId } = await context.params;
    return withProjectIdentityBody(request, (body) =>
      updateInstanceRepositorySelection(auth.user, instanceId, body),
    );
  },
);
