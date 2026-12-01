import { handleMemorySyncRequest } from '@/lib/memory-sync/route-support';
import { listProjectMemorySyncModes } from '@/lib/memory-sync/settings-service';
import { v1Route } from '@/lib/observability/api-route';

export const GET = v1Route(
  'memory-sync/settings/projects',
  async (request: Request): Promise<Response> =>
    handleMemorySyncRequest(request, async ({ user }) =>
      Response.json({ projects: await listProjectMemorySyncModes(user.id) }),
    ),
);
