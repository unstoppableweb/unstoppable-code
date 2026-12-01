import { accountRoute } from '@/lib/observability/api-route';
import {
  disconnectGitHub,
  startGitHubConnect,
} from '@/lib/teams/github-connection-service';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';
import { getRequestOrigin } from '@/lib/request-origin';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const POST = accountRoute(
  'teams/[orgId]/github/connect',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { orgId } = await params;
    try {
      const origin = await getRequestOrigin();
      const result = await startGitHubConnect(
        authResult.user,
        orgId,
        origin.origin,
      );
      return Response.json(
        { installUrl: result.installUrl },
        { headers: { 'Set-Cookie': result.stateCookie } },
      );
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);

export const DELETE = accountRoute(
  'teams/[orgId]/github/connect',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { orgId } = await params;
    try {
      await disconnectGitHub(authResult.user, orgId);
      return new Response(null, { status: 204 });
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
