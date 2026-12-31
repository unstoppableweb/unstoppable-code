import 'server-only';
import { requireBrandForRequest } from '@/lib/brand';
import { z } from 'zod';
import {
  CAPABILITY_SETUP_DISMISSED_RECOMMENDATION_LIMIT,
  CAPABILITY_SETUP_ITEM_LIMIT,
  CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS,
  CapabilitySetupItemRefSchema,
  IssueTrackerConnectionSchema,
  StoredProjectRecommendedConnectorSetupSchema,
  StoredProjectConnectorSetupSchema,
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
  getProjectCapabilitySetup,
  updateProjectCapabilitySetup,
  capabilitySetupDigestInput,
} from './service';

const MAX_BODY_BYTES = 512 * 1024;

const UPDATE = 'core.catalog.projectSetup.update';
const updateResult =
  CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS[UPDATE].result;

const refs = z
  .array(CapabilitySetupItemRefSchema)
  .max(CAPABILITY_SETUP_ITEM_LIMIT);

const updateSchema = z.strictObject({
  expectedRevision: z.number().int().min(0),
  added: refs,
  removed: refs,
  dismissedRecommendations: z
    .array(z.string().min(1).max(1024))
    .max(CAPABILITY_SETUP_DISMISSED_RECOMMENDATION_LIMIT),
  connectors: StoredProjectConnectorSetupSchema.optional(),
  recommendedConnectors:
    StoredProjectRecommendedConnectorSetupSchema.optional(),
  issueTracker: IssueTrackerConnectionSchema.nullable().optional(),
  idempotencyKey: z.string().min(1).max(512),
});

export async function handleProjectSetup(
  request: Request,
  projectId: string,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;
  try {
    if (request.method !== 'PUT')
      return Response.json(
        await getProjectCapabilitySetup(
          prismaCapabilitySetupStore,
          auth.user.id,
          projectId,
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
    if (!parsed.success) return jsonError(400, 'Invalid project setup');
    const { idempotencyKey, ...input } = parsed.data;
    const params = { projectId, ...input };
    const result = await keyedCapabilitySetupWrite(
      principalId,
      { name: UPDATE, result: updateResult },
      idempotencyKey,
      capabilitySetupDigestInput(params, brand.id),
      (store) =>
        updateProjectCapabilitySetup(store, auth.user.id, params, brand.id),
    );
    return Response.json(result, { headers: NO_STORE });
  } catch (error) {
    return capabilitySetupRefusal(error, 'Project setup');
  }
}
