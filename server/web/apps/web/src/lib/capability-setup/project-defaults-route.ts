// ---------------------------------------------------------------------------
// The organization Settings Project defaults page's compatibility route
// (CAN-6237): GET and PUT `/api/v1/settings/organization/[orgId]/project-defaults`.
//
// The browser does not reach the web core connection from Settings yet
// (CAN-4094), so the page reads and saves here, over the same service, store
// and keyed idempotency as `core.catalog.organizationDefaults.get` /
// `.update`. Desktop main calls those operations directly. The service owns
// permissions and the revision compare-and-set; this only maps its refusals
// to the settings error contract.
// ---------------------------------------------------------------------------

import 'server-only';
import { requireBrandForRequest } from '@/lib/brand';
import { z } from 'zod';
import {
  CAPABILITY_SETUP_ITEM_LIMIT,
  CapabilitySetupConnectorRefSchema,
  CapabilitySetupItemRefSchema,
  StoredOrganizationRecommendedConnectorsSchema,
  StoredOrganizationSuggestedBotsSchema,
} from '@canopy/protocol/canopy-core';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import { webCorePrincipalId } from '@/lib/web-core/identity';
import { prismaCapabilitySetupStore } from './prisma-store';
import {
  NO_STORE,
  capabilitySetupRefusal,
  keyedCapabilitySetupWrite,
} from './route-support';
import {
  OrganizationDefaultsUpdateReceiptSchema,
  getOrganizationCapabilityDefaults,
  organizationDefaultsUpdateResult,
  updateOrganizationCapabilityDefaults,
  capabilitySetupDigestInput,
} from './service';

const MAX_BODY_BYTES = 128 * 1024;

const UPDATE = 'core.catalog.organizationDefaults.update';

const updateSchema = z.strictObject({
  expectedRevision: z.number().int().min(0),
  items: z.array(CapabilitySetupItemRefSchema).max(CAPABILITY_SETUP_ITEM_LIMIT),
  /** The default connections (CAN-6246); absent leaves them unchanged. */
  connectors: z
    .array(CapabilitySetupConnectorRefSchema)
    .max(CAPABILITY_SETUP_ITEM_LIMIT)
    .optional(),
  recommendedConnectors:
    StoredOrganizationRecommendedConnectorsSchema.optional(),
  /** The Bots suggested to every member (CAN-9817); absent keeps them. */
  suggestedBots: StoredOrganizationSuggestedBotsSchema.optional(),
  idempotencyKey: z.string().min(1).max(512),
});

/** GET reads the defaults and candidates; PUT replaces the defaults. */
export async function handleProjectDefaults(
  request: Request,
  organizationId: string,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;
  try {
    if (request.method !== 'PUT')
      return Response.json(
        await getOrganizationCapabilityDefaults(
          prismaCapabilitySetupStore,
          auth.user.id,
          organizationId,
          brand.id,
        ),
        { headers: NO_STORE },
      );
    const principalId = webCorePrincipalId(auth.user);
    if (principalId === null) return jsonError(403, 'Forbidden');
    const body = await parseJsonBody(request, {
      maxBytes: MAX_BODY_BYTES,
    });
    if (!body.ok) return body.response;
    const parsed = updateSchema.safeParse(body.body);
    if (!parsed.success) return jsonError(400, 'Invalid project defaults');
    const { idempotencyKey, ...input } = parsed.data;
    const params = { organizationId, ...input };
    // The key stores a receipt without Bot details (CAN-9817); the answer
    // describes the suggested Bots from a live read.
    const receipt = await keyedCapabilitySetupWrite(
      principalId,
      { name: UPDATE, result: OrganizationDefaultsUpdateReceiptSchema },
      idempotencyKey,
      capabilitySetupDigestInput(params, brand.id),
      (store) =>
        updateOrganizationCapabilityDefaults(
          store,
          auth.user.id,
          params,
          brand.id,
        ),
    );
    return Response.json(
      await organizationDefaultsUpdateResult(
        prismaCapabilitySetupStore,
        auth.user.id,
        receipt,
      ),
      { headers: NO_STORE },
    );
  } catch (error) {
    return capabilitySetupRefusal(error, 'Project defaults');
  }
}
