import { accountRoute } from '@/lib/observability/api-route';
import { getRoutingBacktest } from '@/lib/model-routing/routing-backtest-service';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';

interface RouteContext {
  params: Promise<{ backtestId: string }>;
}

/** Progress and results for one of the signed-in user's estimates. */
export const GET = accountRoute(
  'model-routing-backtests/[backtestId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) return authResult.response;
    const { backtestId } = await params;
    try {
      const backtest = await getRoutingBacktest(
        authResult.user,
        null,
        backtestId,
      );
      return Response.json({ backtest });
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
