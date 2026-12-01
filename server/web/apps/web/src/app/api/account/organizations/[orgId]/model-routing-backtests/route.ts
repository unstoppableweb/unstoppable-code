import { accountRoute } from '@/lib/observability/api-route';
import {
  createRoutingBacktest,
  lookupRoutingBacktest,
  parseRoutingBacktestCreateRequest,
} from '@/lib/model-routing/routing-backtest-service';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';
import { parseRoutingBacktestLookupParams } from '@/lib/model-routing/routing-backtest-params';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

/** Cached run for the range and filter, plus an estimate for a new one. */
export const GET = accountRoute(
  'organizations/[orgId]/model-routing-backtests',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) return authResult.response;
    const { orgId } = await params;
    try {
      const lookup = await lookupRoutingBacktest(
        authResult.user,
        orgId,
        parseRoutingBacktestLookupParams(new URL(request.url).searchParams),
      );
      return Response.json(lookup);
    } catch (error) {
      return teamErrorResponse(error, { organizationId: orgId });
    }
  },
);

/** Start (or return the cached) automatic model routing estimate. */
export const POST = accountRoute(
  'organizations/[orgId]/model-routing-backtests',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) return authResult.response;
    const { orgId } = await params;
    try {
      const body: unknown = await request.json().catch(() => null);
      const created = await createRoutingBacktest(
        authResult.user,
        orgId,
        parseRoutingBacktestCreateRequest(body),
      );
      return Response.json(created, { status: created.cached ? 200 : 202 });
    } catch (error) {
      return teamErrorResponse(error, { organizationId: orgId });
    }
  },
);
