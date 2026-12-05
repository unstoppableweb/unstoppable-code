// ---------------------------------------------------------------------------
// Compatibility settings routes for organization recommended connectors:
//   GET  /api/v1/settings/organization/[orgId]/recommended-connectors
//   POST /api/v1/settings/organization/[orgId]/recommended-connectors/projects
//
// Runs over the same service, lock, and keyed idempotency as
// `core.catalog.recommendedConnectors.organization.list` and
// `core.catalog.recommendedConnectors.projects.update`.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import {
  CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS,
  CatalogOrganizationRecommendedConnectorsListParamsSchema,
  CatalogRecommendedConnectorProjectsUpdateParamsSchema,
} from '@canopy/protocol/canopy-core';
import { allowedClientOrigins } from '@/lib/backend-api/config';
import { requireBrandForRequest } from '@/lib/brand';
import { buildBrowserUserFeatureFlagContext } from '@/lib/feature-flags/context';
import { isMcpAccountConnectionsEnabledFor } from '@/lib/feature-flags/mcp-account-connections';
import { loggerFor } from '@/lib/logger';
import { getRequestOriginFromHeaders } from '@/lib/request-origin';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import { withTransactionalIdempotency } from '@/lib/web-core/idempotency';
import { webCorePrincipalId } from '@/lib/web-core/identity';
import { WebCoreError } from '@/lib/web-core/operations';
import { NO_STORE, errorBody } from './route-support';
import {
  OrganizationRecommendedConnectorError,
  applyOrganizationRecommendedConnectorProjects,
  assertOrganizationRecommendedConnectorsAdmin,
  createPrismaOrganizationRecommendedConnectorsStore,
  listOrganizationRecommendedConnectors,
  prismaOrganizationRecommendedConnectorsStore,
  withOrganizationRecommendationWriteGate,
} from './organization-recommended-connectors';

const log = loggerFor('capability-setup/recommended-connectors-admin-route');

const MAX_PROJECTS_BODY_BYTES = 256 * 1024;
const UPDATE = 'core.catalog.recommendedConnectors.projects.update';
const UPDATE_RESULT =
  CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS[UPDATE].result;

const ProjectsBodySchema = z.strictObject({
  serverKey:
    CatalogRecommendedConnectorProjectsUpdateParamsSchema.shape.serverKey,
  everyProject: z.boolean(),
  expectedEveryProject: z.boolean(),
  changes: CatalogRecommendedConnectorProjectsUpdateParamsSchema.shape.changes,
  applyEveryVisibleProject: z.boolean().optional(),
  removeEverywhere: z.boolean().optional(),
  expectedAffectedProjectsFingerprint: z.string().min(1).max(128).optional(),
  expectedVisibleProjectsFingerprint: z.string().min(1).max(128).optional(),
  idempotencyKey: z.string().min(1).max(512),
});

/**
 * Cookie-authenticated writes require a trusted browser Origin (same public
 * origin or an explicitly allowed split-deployment client origin).
 */
function originRefusal(request: Request): Response | null {
  const origin = request.headers.get('origin');
  const trusted =
    origin !== null &&
    (origin === getRequestOriginFromHeaders(request).origin ||
      allowedClientOrigins().includes(origin));
  if (!trusted) return errorBody(403, 'Invalid request origin');
  return null;
}

function refusal(error: unknown): Response {
  if (error instanceof OrganizationRecommendedConnectorError) {
    switch (error.code) {
      case 'notFound':
        return errorBody(
          404,
          error.message,
          'core.catalog.recommendedConnectors.notFound',
        );
      case 'notEditor':
        return errorBody(
          403,
          error.message,
          'core.catalog.recommendedConnectors.notEditor',
        );
      case 'invalidServer':
        return errorBody(
          400,
          error.message,
          'core.catalog.recommendedConnectors.invalidServer',
        );
      case 'invalidArgument':
        return errorBody(400, error.message);
      case 'changed':
        return errorBody(
          409,
          error.message,
          'core.catalog.recommendedConnectors.changed',
        );
      case 'tooMany':
        return errorBody(
          409,
          error.message,
          'core.catalog.recommendedConnectors.tooMany',
        );
    }
  }
  if (error instanceof WebCoreError) {
    if (error.payload.kind === 'invalid_argument')
      return errorBody(400, error.payload.message);
    if (error.payload.kind === 'failed_precondition')
      return errorBody(409, error.payload.message, error.payload.code);
    return errorBody(503, error.payload.message);
  }
  log.error('Organization recommended connectors request failed', {
    errorName: error instanceof Error ? error.name : typeof error,
  });
  return errorBody(500, 'Organization recommended connectors request failed');
}

export async function handleOrganizationRecommendedConnectorsList(
  request: Request,
  organizationId: string,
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

    const url = new URL(request.url);
    const rawCursor = url.searchParams.get('cursor');
    const rawQuery = url.searchParams.get('query');
    const rawServerKey = url.searchParams.get('serverKey');
    const rawProjectsCursor = url.searchParams.get('projectsCursor');
    const parsedParams =
      CatalogOrganizationRecommendedConnectorsListParamsSchema.safeParse({
        organizationId,
        ...(rawCursor === null ? {} : { cursor: rawCursor }),
        ...(rawQuery === null ? {} : { query: rawQuery }),
        ...(rawServerKey === null ? {} : { serverKey: rawServerKey }),
        ...(rawProjectsCursor === null
          ? {}
          : { projectsCursor: rawProjectsCursor }),
      });
    if (!parsedParams.success) return errorBody(400, 'Invalid query');

    return Response.json(
      await listOrganizationRecommendedConnectors(
        prismaOrganizationRecommendedConnectorsStore,
        auth.user.id,
        organizationId,
        brand.id,
        {
          ...(parsedParams.data.cursor === undefined
            ? {}
            : { cursor: parsedParams.data.cursor }),
          ...(parsedParams.data.query === undefined
            ? {}
            : { query: parsedParams.data.query }),
          ...(parsedParams.data.serverKey === undefined
            ? {}
            : { serverKey: parsedParams.data.serverKey }),
          ...(parsedParams.data.projectsCursor === undefined
            ? {}
            : { projectsCursor: parsedParams.data.projectsCursor }),
        },
      ),
      { headers: NO_STORE },
    );
  } catch (error) {
    return refusal(error);
  }
}

export async function handleOrganizationRecommendedConnectorProjects(
  request: Request,
  organizationId: string,
): Promise<Response> {
  const originError = originRefusal(request);
  if (originError !== null) return originError;
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  const principalId = webCorePrincipalId(auth.user);
  if (principalId === null) return jsonError(403, 'Forbidden');
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;
  try {
    if (
      !(await isMcpAccountConnectionsEnabledFor(
        await buildBrowserUserFeatureFlagContext(auth.user),
      ))
    )
      return errorBody(404, 'Not found');

    const body = await parseJsonBody(request, {
      maxBytes: MAX_PROJECTS_BODY_BYTES,
    });
    if (!body.ok) return body.response;
    const parsed = ProjectsBodySchema.safeParse(body.body);
    if (!parsed.success) return jsonError(400, 'Invalid request');
    const { idempotencyKey, ...input } = parsed.data;

    await assertOrganizationRecommendedConnectorsAdmin(
      auth.user.id,
      organizationId,
      prismaOrganizationRecommendedConnectorsStore,
    );
    const saved = await withOrganizationRecommendationWriteGate(
      organizationId,
      () =>
        withTransactionalIdempotency(
          { principalId },
          { name: UPDATE, result: UPDATE_RESULT },
          idempotencyKey,
          { organizationId, brandId: brand.id, ...input },
          async (tx) => ({
            item: await applyOrganizationRecommendedConnectorProjects(
              createPrismaOrganizationRecommendedConnectorsStore(tx),
              auth.user.id,
              organizationId,
              brand.id,
              input,
            ),
          }),
        ),
    );
    await assertOrganizationRecommendedConnectorsAdmin(
      auth.user.id,
      organizationId,
      prismaOrganizationRecommendedConnectorsStore,
    );
    return Response.json(saved, { headers: NO_STORE });
  } catch (error) {
    return refusal(error);
  }
}
