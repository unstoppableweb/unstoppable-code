import { memorySyncAccountRequest } from '@/lib/memory-sync/account-route-support';
import { webMemoryStatus } from '@/lib/memory-sync/web-explorer-service';
import { accountRoute } from '@/lib/observability/api-route';

export const GET = accountRoute(
  'memory-sync/status',
  (request: Request): Promise<Response> =>
    memorySyncAccountRequest(request, { write: false }, async (user) =>
      Response.json(await webMemoryStatus(user.id)),
    ),
);
