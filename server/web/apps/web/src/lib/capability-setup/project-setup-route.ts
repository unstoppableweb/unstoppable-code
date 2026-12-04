// ---------------------------------------------------------------------------
// The shared project setup panel's compatibility route (CAN-6239): GET and
// PUT `/api/v1/settings/projects/[projectId]/setup`.
//
// The browser reads and saves an organization project's shared skills and
// plugins here, over the same service, store and keyed write as
// `core.catalog.projectSetup.get` / `.update`, which desktop main calls
// directly. The service decides who may read (project read access) and save
// (project administration), and owns the revision compare-and-set.
// ---------------------------------------------------------------------------

import 'server-only';
import { requireBrandForRequest } from '@/lib/brand';
import { z } from 'zod';
import {
  CAPABILITY_SETUP_DISMISSED_RECOMMENDATION_LIMIT,
  CAPABILITY_SETUP_ITEM_LIMIT,
  CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS,
  CapabilitySetupItemRefSchema,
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
  /**
   * The project's connections and tool limits (CAN-6246, CAN-6248); absent
   * leaves them unchanged.
   */
  connectors: StoredProjectConnectorSetupSchema.optional(),
  recommendedConnectors:
    StoredProjectRecommendedConnectorSetupSchema.optional(),
  idempotencyKey: z.string().min(1).max(512),
});

/** GET reads the project's setup; PUT replaces its own part of it. */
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
