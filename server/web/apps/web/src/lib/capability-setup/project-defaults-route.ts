import 'server-only';
import { requireBrandForRequest } from '@/lib/brand';
import { z } from 'zod';
import {
  CAPABILITY_SETUP_ITEM_LIMIT,
  CapabilitySetupConnectorRefSchema,
  CapabilitySetupItemRefSchema,
  IssueTrackerConnectionSchema,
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
  connectors: z
    .array(CapabilitySetupConnectorRefSchema)
    .max(CAPABILITY_SETUP_ITEM_LIMIT)
    .optional(),
  recommendedConnectors:
    StoredOrganizationRecommendedConnectorsSchema.optional(),
  suggestedBots: StoredOrganizationSuggestedBotsSchema.optional(),
  issueTracker: IssueTrackerConnectionSchema.nullable().optional(),
  idempotencyKey: z.string().min(1).max(512),
});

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
