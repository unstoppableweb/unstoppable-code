import { handleMemorySyncRequest } from '@/lib/memory-sync/route-support';
import { listMemoryScopes } from '@/lib/memory-sync/scope-service';
import { v1Route } from '@/lib/observability/api-route';

export const GET = v1Route(
  'memory-sync/scopes',
  async (request: Request): Promise<Response> =>
    handleMemorySyncRequest(request, async ({ user }) =>
      Response.json({ scopes: await listMemoryScopes(user.id) }),
    ),
);
