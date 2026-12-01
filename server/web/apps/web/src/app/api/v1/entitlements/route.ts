// ---------------------------------------------------------------------------
// GET /api/v1/entitlements (CAN-1031 / T20).
//
// The desktop-facing capability surface. Returns the caller's capability list
// (every capability; the tier-era plan/trial fields are compat constants) so
// desktop gates features on CAPABILITIES. Brand-agnostic, csk-authed route.
//
// Native Canopy is the only entitlements source (CAN-1557): the real resolver is
// always used, keyed on the caller's Canopy externalId. It no longer gates on
// `canopy-billing-enabled` and has no legacy AI-Credits mirror.
// ---------------------------------------------------------------------------

import { isModelLibraryRequiresPurchaseForApiUser } from '@/lib/feature-flags/model-library';
import { resolveUserEntitlements } from '@/lib/billing/entitlements';
import {
  getCurrentCanopyApiUser,
  isGuestPrincipal,
} from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';
import { AI_CREDITS_WORK_OWNER_HEADER } from '@canopy/protocol';
import { resolveRequestWorkOwner } from '@/lib/work-owner/resolve-work-owner';
import { workOwnerRefusalStatus } from '@/lib/work-owner/verified-work-owner';
import { resolveModelLibraryAccess } from '@/lib/billing/model-library-access';

export const dynamic = 'force-dynamic';

export const GET = v1Route(
  'entitlements',
  async (request: Request): Promise<Response> => {
    // csk auth (same failure relay as every other v1 route).
    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return Response.json(
        { error: authResult.error },
        { status: authResult.status },
      );
    }

    const workOwner = request.headers.has(AI_CREDITS_WORK_OWNER_HEADER)
      ? await resolveRequestWorkOwner(request, authResult.user, 'entitlements')
      : undefined;
    if (workOwner?.status === 'refused')
      return Response.json(
        { error: { code: workOwner.code, message: workOwner.message } },
        { status: workOwnerRefusalStatus(workOwner.code) },
      );
    const requiresPurchase = await isModelLibraryRequiresPurchaseForApiUser(
      authResult.user,
    );
    // Desktop deep-links to org billing, so this is the one route that needs
    // `billingManageableOrg` resolved (the extra membership query is gated off for
    // every other caller of the resolver).
    const entitlements = await resolveUserEntitlements(
      authResult.user.externalId,
      {
        modelLibraryRequiresPurchase: requiresPurchase,
        modelLibraryIsGuest: isGuestPrincipal(authResult.user),
        includeManageableOrg: true,
      },
    );
    if (workOwner?.status !== 'verified') return Response.json(entitlements);
    const access =
      workOwner.owner.kind === 'personal'
        ? entitlements.modelLibrary
        : await resolveModelLibraryAccess({
            principal: {
              id: authResult.user.id,
              isGuest: isGuestPrincipal(authResult.user),
            },
            owner: workOwner.owner,
            requiresPurchase,
          });
    return Response.json({
      ...entitlements,
      workModelLibrary: {
        owner:
          workOwner.owner.kind === 'personal'
            ? { kind: 'personal' }
            : {
                kind: 'organization',
                organizationId: workOwner.owner.externalId,
              },
        access,
      },
    });
  },
);
