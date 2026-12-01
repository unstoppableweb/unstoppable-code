import { accountRoute } from '@/lib/observability/api-route';
import {
  createRoutingBacktest,
  lookupRoutingBacktest,
  parseRoutingBacktestCreateRequest,
} from '@/lib/model-routing/routing-backtest-service';
import { parseRoutingBacktestLookupParams } from '@/lib/model-routing/routing-backtest-params';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';

/** The signed-in user's cached estimate for the range, plus a new-run estimate. */
export const GET = accountRoute(
  'model-routing-backtests',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) return authResult.response;
    try {
      const params = parseRoutingBacktestLookupParams(
        new URL(request.url).searchParams,
      );
      const lookup = await lookupRoutingBacktest(authResult.user, null, {
        startIso: params.startIso,
        endIso: params.endIso,
      });
      return Response.json(lookup);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);

/** Start (or return the cached) estimate over the user's own turns. */
export const POST = accountRoute(
  'model-routing-backtests',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) return authResult.response;
    try {
      const body: unknown = await request.json().catch(() => null);
      const parsed = parseRoutingBacktestCreateRequest(body);
      const created = await createRoutingBacktest(authResult.user, null, {
        startIso: parsed.startIso,
        endIso: parsed.endIso,
        mode: parsed.mode,
      });
      return Response.json(created, { status: created.cached ? 200 : 202 });
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
