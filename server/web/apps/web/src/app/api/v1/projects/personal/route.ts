import { v1Route } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/tracked-workspaces/bearer-support';
import {
  projectIdentityRead,
  requireProjectIdentityApiUser,
  withProjectIdentityBody,
} from '@/lib/tracked-workspaces/project-identity/route-support';
import {
  createPersonalCloudProject,
  listPersonalCloudProjects,
} from '@/lib/tracked-workspaces/project-identity/service';
import { isUuid } from '@/lib/uuid';

export const GET = v1Route(
  'projects/personal',
  async (request: Request): Promise<Response> => {
    const auth = await requireProjectIdentityApiUser(request, 'read');
    if (!auth.ok) return auth.response;
    const params = new URL(request.url).searchParams;
    const deviceId = params.get('deviceId') ?? '';
    const generation = params.get('installationGeneration') ?? '';
    if (!isUuid(deviceId) || !/^(?:0|[1-9][0-9]{0,8})$/.test(generation))
      return jsonError(400, 'deviceId and installationGeneration are required');
    return projectIdentityRead(() =>
      listPersonalCloudProjects(auth.user, {
        deviceId: deviceId.toLowerCase(),
        installationGeneration: Number(generation),
      }),
    );
  },
);

export const POST = v1Route(
  'projects/personal',
  async (request: Request): Promise<Response> => {
    const auth = await requireProjectIdentityApiUser(request, 'write');
    if (!auth.ok) return auth.response;
    return withProjectIdentityBody(request, (body) =>
      createPersonalCloudProject(auth.user, body, { mergeDuplicates: true }),
    );
  },
);
