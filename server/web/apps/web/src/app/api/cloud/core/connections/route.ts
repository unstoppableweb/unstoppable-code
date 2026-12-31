import { cloudRoute } from '@/lib/observability/api-route';
import {
  endOrphanedTerminalsLater,
  openWebCoreConnection,
  resolveWebCoreSession,
  webCoreSurfaceUser,
} from '@/lib/web-core/connections';
import { webCoreOpenThrottled } from '@/lib/web-core/open-limit';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const POST = cloudRoute(
  'core/connections',
  async (request: Request): Promise<Response> => {
    const session = await resolveWebCoreSession(request);
    if (session instanceof Response) return session;
    const opened = await openWebCoreConnection(session);
    endOrphanedTerminalsLater(session);
    return Response.json(opened, {
      status: 201,
      headers: { 'Cache-Control': 'no-store' },
    });
  },
  {
    surfaceUser: async (request: Request) =>
      webCoreOpenThrottled(request) ?? webCoreSurfaceUser(request),
  },
);
