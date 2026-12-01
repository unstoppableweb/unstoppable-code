import {
  buildCapabilityCatalog,
  type CapabilityCatalogResponse,
} from '@/lib/capabilities/capability-catalog-service';
import { resolveCapabilityProducerContext } from '@/lib/capabilities/cloud-chat-capability-request';
import {
  CloudNotFoundError,
  getWorkspaceCapabilityDefaults,
} from '@/lib/cloud/cloud-service';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

/**
 * `GET /api/cloud/capabilities/catalog[?workspaceId=]`; shared with the first
 * screen (see `workspaces.ts`).
 */
export async function respondCloudCapabilityCatalog(
  request: Request,
): Promise<Response> {
  const catalog = await loadCloudCapabilityCatalog(request);
  return catalog instanceof Response ? catalog : Response.json(catalog);
}

/** The catalog `respondCloudCapabilityCatalog` serves, or its error response. */
export async function loadCloudCapabilityCatalog(
  request: Request,
): Promise<CapabilityCatalogResponse | Response> {
  const auth = await getCurrentSessionUser(request, {
    allowAnonymous: true,
  });
  if (!auth.ok) return auth.response;
  const workspaceId = new URL(request.url).searchParams.get('workspaceId');
  let ownerUserId: number | null | undefined;
  let ownerOrganizationId: number | null | undefined;
  if (workspaceId !== null) {
    try {
      ({ ownerOrganizationId, ownerUserId } =
        await getWorkspaceCapabilityDefaults(
          auth.user.id,
          workspaceId,
          request,
        ));
    } catch (error) {
      if (error instanceof CloudNotFoundError) {
        return jsonError(404, 'workspace not found');
      }
      throw error;
    }
  }
  const producerContext = await resolveCapabilityProducerContext(
    request,
    auth.user,
  );
  // A host that maps to no brand propagates its own 404 rather than
  // masquerading as a 401.
  if (producerContext instanceof Response) {
    return producerContext;
  }
  if (producerContext === null) {
    return jsonError(401, 'unauthorized');
  }
  return buildCapabilityCatalog(
    producerContext.user,
    producerContext.brandExternalId,
    ownerOrganizationId === undefined
      ? undefined
      : { ownerOrganizationId, ownerUserId },
  );
}
