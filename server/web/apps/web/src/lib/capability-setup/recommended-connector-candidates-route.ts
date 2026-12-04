import 'server-only';
import type {
  CatalogRecommendedConnectorCandidatesParams,
  RecommendedConnectorScope,
} from '@canopy/protocol/canopy-core';
import { ORGANIZATION_SETTINGS_OPERATIONS } from '@canopy/protocol/settings/operations-organization';
import { requireBrandForRequest } from '@/lib/brand';
import { buildBrowserUserFeatureFlagContext } from '@/lib/feature-flags/context';
import { isMcpAccountConnectionsEnabledFor } from '@/lib/feature-flags/mcp-account-connections';
import { getCurrentSessionUser } from '@/lib/session-user';
import { prismaCapabilitySetupStore } from './prisma-store';
import { NO_STORE, capabilitySetupRefusal, errorBody } from './route-support';
import {
  listRecommendedConnectorCandidates,
  RecommendedConnectorCandidatesError,
} from './service';

function parseParams(
  request: Request,
  scope: RecommendedConnectorScope,
): CatalogRecommendedConnectorCandidatesParams | null {
  const query = Object.fromEntries(new URL(request.url).searchParams);
  if (scope.kind === 'organization') {
    const parsed = ORGANIZATION_SETTINGS_OPERATIONS[
      'organization.settings.projectDefaults.recommendedConnectorCandidates'
    ].input.safeParse({ ...query, organizationId: scope.organizationId });
    if (!parsed.success) return null;
    const { organizationId, ...page } = parsed.data;
    return { ...page, scope: { kind: 'organization', organizationId } };
  }
  const parsed = ORGANIZATION_SETTINGS_OPERATIONS[
    'organization.projects.setup.recommendedConnectorCandidates'
  ].input.safeParse({ ...query, projectId: scope.projectId });
  if (!parsed.success) return null;
  const { projectId, ...page } = parsed.data;
  return { ...page, scope: { kind: 'project', projectId } };
}

export async function handleRecommendedConnectorCandidates(
  request: Request,
  scope: RecommendedConnectorScope,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;
  try {
    if (
      !(await isMcpAccountConnectionsEnabledFor(
        await buildBrowserUserFeatureFlagContext(auth.user),
      ))
    )
      return errorBody(404, 'Not found');

    const params = parseParams(request, scope);
    if (params === null)
      return errorBody(400, 'Invalid recommended connector candidates query');

    return Response.json(
      await listRecommendedConnectorCandidates(
        prismaCapabilitySetupStore,
        auth.user.id,
        brand.id,
        params,
      ),
      { headers: NO_STORE },
    );
  } catch (error) {
    if (error instanceof RecommendedConnectorCandidatesError)
      return errorBody(error.code === 'notEditor' ? 403 : 400, error.message);
    return capabilitySetupRefusal(error, 'Recommended connector candidates');
  }
}
