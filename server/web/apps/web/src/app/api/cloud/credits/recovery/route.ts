import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { isCanopyBillingEnabledForBrowserUser } from '@/lib/feature-flags/billing';
import { getUserCreditsSummary } from '@/lib/billing/credits-summary-service';
import {
  projectCloudCreditRecovery,
  readRecoveryOwnKeyCompute,
} from '@/lib/billing/cloud-credit-recovery-service';
import {
  CloudNotFoundError,
  getOwnedWorkspace,
} from '@/lib/cloud/cloud-service';
import { assertCloudWorkOwner } from '@/lib/cloud/cloud-work-owner';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';
import { INSTRUMENTED_ERROR_CODE_HEADER } from '@/lib/observability/instrumented-route';
import { requireMembership, TeamServiceError } from '@/lib/teams/team-service';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const GET = cloudRoute(
  'credits/recovery',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    const workspaceId = new URL(request.url).searchParams.get('workspaceId');
    let ownerOrganization;
    let canFundOwner = true;
    try {
      if (workspaceId) {
        const workspace = await getOwnedWorkspace(
          auth.user.id,
          workspaceId,
          request,
        );
        ownerOrganization = await assertCloudWorkOwner(
          auth.user.id,
          workspace.ownerOrganization,
        );
        if (ownerOrganization)
          canFundOwner =
            (
              await requireMembership(
                auth.user.id,
                ownerOrganization.externalId,
              )
            ).role === 'OWNER';
      }
    } catch (error) {
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, 'not found');
      }
      if (error instanceof TeamServiceError)
        return jsonError(error.status, error.message);
      if (error instanceof WorkOwnerRefusedError) {
        return Response.json(
          { error: { code: error.code, message: error.message } },
          {
            status: error.status,
            headers: { [INSTRUMENTED_ERROR_CODE_HEADER]: error.code },
          },
        );
      }
      throw error;
    }

    const [summary, billingEnabled, ownKeyCompute] = await Promise.all([
      getUserCreditsSummary(
        {
          id: auth.user.id,
          externalId: auth.user.externalId,
        },
        { organization: ownerOrganization ?? undefined },
      ),
      isCanopyBillingEnabledForBrowserUser(auth.user),
      readRecoveryOwnKeyCompute(auth.user, ownerOrganization ?? null),
    ]);

    return Response.json({
      ...projectCloudCreditRecovery(
        summary,
        billingEnabled && canFundOwner,
        ownKeyCompute,
      ),
      ...(ownerOrganization
        ? { organizationId: ownerOrganization.externalId }
        : {}),
    });
  },
);
