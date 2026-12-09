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

/**
 * Opens a web core protocol connection for a browser session (CAN-4155) or a
 * desktop key (CAN-5989).
 */
export const POST = cloudRoute(
  'core/connections',
  async (request: Request): Promise<Response> => {
    const session = await resolveWebCoreSession(request);
    if (session instanceof Response) return session;
    const opened = await openWebCoreConnection(session);
    endOrphanedTerminalsLater(session);
    // A desktop-key connection's token appears here only; never cache it.
    return Response.json(opened, {
      status: 201,
      headers: { 'Cache-Control': 'no-store' },
    });
  },
  {
    // The open cap answers first, so a refused open costs no database work.
    surfaceUser: async (request: Request) =>
      webCoreOpenThrottled(request) ?? webCoreSurfaceUser(request),
  },
);
