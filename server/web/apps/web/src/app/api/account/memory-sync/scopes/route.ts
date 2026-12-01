import { memorySyncAccountRequest } from '@/lib/memory-sync/account-route-support';
import { listWebMemoryScopes } from '@/lib/memory-sync/web-explorer-service';
import { accountRoute } from '@/lib/observability/api-route';

/** The signed-in account's synced memory scopes, the user scope first. */
export const GET = accountRoute(
  'memory-sync/scopes',
  (request: Request): Promise<Response> =>
    memorySyncAccountRequest(request, { write: false }, async (user) =>
      Response.json({ scopes: await listWebMemoryScopes(user.id) }),
    ),
);
