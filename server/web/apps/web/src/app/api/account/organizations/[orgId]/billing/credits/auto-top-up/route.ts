import { accountRoute } from '@/lib/observability/api-route';
import {
  updateAutoTopUpSettings,
  type AutoTopUpSettingsInput,
} from '@/lib/billing/auto-top-up-service';
import { BillingServiceError } from '@/lib/billing/billing-errors';
import {
  billingErrorResponse,
  readAutoTopUpSettingsInput,
  requireBillingApiEnabled,
} from '@/lib/billing/route-support';
import { getCurrentSessionUser } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import { requireMembership, TeamServiceError } from '@/lib/teams/team-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

export const PUT = accountRoute(
  'organizations/[orgId]/billing/credits/auto-top-up',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const disabledResponse = await requireBillingApiEnabled(authResult.user);
    if (disabledResponse) {
      return disabledResponse;
    }

    const parsed = await parseJsonBody(request);
    if (!parsed.ok) {
      return parsed.response;
    }
    const input: AutoTopUpSettingsInput | null = readAutoTopUpSettingsInput(
      parsed.body,
    );
    if (!input) {
      return billingErrorResponse(
        new BillingServiceError(400, 'enabled must be a boolean'),
      );
    }

    const { orgId } = await params;
    try {
      const membership = await requireMembership(authResult.user.id, orgId);
      if (membership.role !== 'OWNER') {
        throw new TeamServiceError(
          403,
          'Only organization owners can manage billing',
        );
      }
      const result = await updateAutoTopUpSettings(
        { organizationId: membership.orgId },
        input,
      );
      return Response.json(result);
    } catch (error) {
      return billingErrorResponse(error);
    }
  },
);
