import {
  memorySyncAccountRequest,
  memorySyncScopeParam,
} from '@/lib/memory-sync/account-route-support';
import { listWebMemoryFiles } from '@/lib/memory-sync/web-explorer-service';
import { accountRoute } from '@/lib/observability/api-route';

interface MemoryScopeRouteContext {
  params: Promise<{ scopeId: string }>;
}

/** A scope's index, topics and pending inbox notes. */
export const GET = accountRoute(
  'memory-sync/scopes/[scopeId]/files',
  (request: Request, context: MemoryScopeRouteContext): Promise<Response> =>
    memorySyncAccountRequest(request, { write: false }, async (user) =>
      Response.json({
        files: await listWebMemoryFiles(
          user.id,
          await memorySyncScopeParam(context),
        ),
      }),
    ),
);
