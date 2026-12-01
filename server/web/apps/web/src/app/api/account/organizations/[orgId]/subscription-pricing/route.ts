import { accountRoute } from '@/lib/observability/api-route';
import {
  getSubscriptionPlanPricing,
  setSubscriptionPlanPriceOverride,
} from '@/lib/teams/subscription-pricing-service';
import { parseJsonBody, teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export const GET = accountRoute(
  'organizations/[orgId]/subscription-pricing',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { orgId } = await params;
    try {
      const pricing = await getSubscriptionPlanPricing(authResult.user, orgId);
      return Response.json(pricing);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);

export const PUT = accountRoute(
  'organizations/[orgId]/subscription-pricing',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) {
      return parsed.response;
    }
    const body = parsed.body;
    if (!isRecord(body) || typeof body.planKey !== 'string') {
      return jsonError(400, 'planKey is required');
    }
    const rawPrice = body.monthlyPriceUsd;
    if (
      rawPrice !== null &&
      (typeof rawPrice !== 'number' || !Number.isFinite(rawPrice))
    ) {
      return jsonError(400, 'monthlyPriceUsd must be a number or null');
    }

    const { orgId } = await params;
    try {
      await setSubscriptionPlanPriceOverride(authResult.user, orgId, {
        planKey: body.planKey,
        monthlyPriceUsd: rawPrice,
      });
      const pricing = await getSubscriptionPlanPricing(authResult.user, orgId);
      return Response.json(pricing);
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
