import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser } from '@/lib/session-user';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { getViewerDataSharingStatus } from '@/lib/telemetry/viewer-data-sharing';

export const dynamic = 'force-dynamic';
export const GET = accountRoute(
  'organizations/[orgId]/data-sharing',
  async (
    request: Request,
    { params }: { params: Promise<{ orgId: string }> },
  ): Promise<Response> => {
    const auth = await getCurrentSessionUser(request);
    let response: Response;
    if (!auth.ok) {
      response = auth.response;
    } else {
      const { orgId } = await params;
      try {
        response = Response.json(
          await getViewerDataSharingStatus(auth.user, orgId),
        );
      } catch (error) {
        response = teamErrorResponse(error);
      }
    }
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.set('Vary', 'Cookie');
    return response;
  },
);
