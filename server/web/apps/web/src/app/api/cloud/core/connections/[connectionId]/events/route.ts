import { cloudRoute } from '@/lib/observability/api-route';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { jsonError } from '@/lib/session-user';
import {
  findWebCoreConnection,
  resolveWebCoreSession,
  webCoreSurfaceUser,
} from '@/lib/web-core/connections';
import { openWebCorePushStream } from '@/lib/web-core/pushes';

// SSE must never be statically optimized or buffered by the framework.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ connectionId: string }>;
}

/**
 * The connection's server pushes as SSE, resumed after `Last-Event-ID`. Off
 * (404) with the realtime streams; leases still work, and a client then
 * learns of an eviction on its next renew.
 */
export const GET = cloudRoute(
  'core/connections/[connectionId]/events',
  async (request: Request, context: RouteContext): Promise<Response> => {
    if (!isRealtimeStreamEnabled()) return jsonError(404, 'not found');
    const session = await resolveWebCoreSession(
      request,
      (await context.params).connectionId,
    );
    if (session instanceof Response) return session;
    const connection = await findWebCoreConnection(
      session,
      (await context.params).connectionId,
    );
    if (!connection) return jsonError(404, 'not found');
    const lastEventId = Number(request.headers.get('last-event-id') ?? 0);
    return openWebCorePushStream(
      connection,
      Number.isSafeInteger(lastEventId) && lastEventId > 0 ? lastEventId : 0,
      request.signal,
      session,
    );
  },
  {
    surfaceUser: async (request: Request, context: RouteContext) =>
      webCoreSurfaceUser(request, (await context.params).connectionId),
  },
);
