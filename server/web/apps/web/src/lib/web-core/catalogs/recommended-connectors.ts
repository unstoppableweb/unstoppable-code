import 'server-only';
import {
  CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS,
  CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS,
  type CatalogRecommendedConnectorCandidatesParams,
  type CatalogRecommendedConnectorCandidatesResult,
} from '@canopy/protocol/canopy-core';
import {
  defineWebCoreOperation,
  refuse,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';
import { signedIn } from './operations';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { buildBrowserUserFeatureFlagContext } from '@/lib/feature-flags/context';
import { isMcpAccountConnectionsEnabledFor } from '@/lib/feature-flags/mcp-account-connections';
import type { RecommendedConnectorsStore } from '@/lib/capability-setup/recommended-connectors';
import type { OrganizationRecommendedConnectorsStore } from '@/lib/capability-setup/organization-recommended-connectors';

async function loadRecommendations() {
  const [service, store, idempotency] = await Promise.all([
    import('@/lib/capability-setup/recommended-connectors'),
    import('@/lib/capability-setup/prisma-store'),
    import('@/lib/web-core/idempotency'),
  ]);
  return { ...service, ...store, ...idempotency };
}

async function loadOrganizationRecommendations() {
  const [service, idempotency] = await Promise.all([
    import('@/lib/capability-setup/organization-recommended-connectors'),
    import('@/lib/web-core/idempotency'),
  ]);
  return { ...service, ...idempotency };
}

let storeOverride: RecommendedConnectorsStore | null = null;
let orgStoreOverride: OrganizationRecommendedConnectorsStore | null = null;

export function setRecommendedConnectorsStoreForTests(
  store: RecommendedConnectorsStore | null,
): void {
  storeOverride = store;
}

export function setOrganizationRecommendedConnectorsStoreForTests(
  store: OrganizationRecommendedConnectorsStore | null,
): void {
  orgStoreOverride = store;
}

type Recommendations = Awaited<ReturnType<typeof loadRecommendations>>;
type OrganizationRecommendations = Awaited<
  ReturnType<typeof loadOrganizationRecommendations>
>;

async function withStore<T>(
  call: (
    store: RecommendedConnectorsStore,
    recommendations: Recommendations,
  ) => Promise<T>,
): Promise<T> {
  const recommendations = await loadRecommendations();
  try {
    return await call(
      storeOverride ?? recommendations.prismaRecommendedConnectorsStore,
      recommendations,
    );
  } catch (error) {
    if (error instanceof recommendations.RecommendedConnectorsError) {
      if (error.code === 'notFound')
        throw refuse('not_found', error.message, {
          code: 'core.catalog.recommendedConnectors.notFound',
        });
      throw refuse('invalid_argument', error.message, {
        code: 'core.catalog.recommendedConnectors.notInForce',
      });
    }
    throw error;
  }
}

async function withOrganizationStore<T>(
  call: (
    store: OrganizationRecommendedConnectorsStore,
    loaded: OrganizationRecommendations,
  ) => Promise<T>,
): Promise<T> {
  const loaded = await loadOrganizationRecommendations();
  try {
    return await call(
      orgStoreOverride ?? loaded.prismaOrganizationRecommendedConnectorsStore,
      loaded,
    );
  } catch (error) {
    if (error instanceof loaded.OrganizationRecommendedConnectorError) {
      switch (error.code) {
        case 'notFound':
          throw refuse('not_found', error.message, {
            code: 'core.catalog.recommendedConnectors.notFound',
          });
        case 'notEditor':
          throw refuse('permission_denied', error.message, {
            code: 'core.catalog.recommendedConnectors.notEditor',
          });
        case 'invalidServer':
          throw refuse('invalid_argument', error.message, {
            code: 'core.catalog.recommendedConnectors.invalidServer',
          });
        case 'invalidArgument':
          throw refuse('invalid_argument', error.message);
        case 'changed':
          throw refuse('failed_precondition', error.message, {
            code: 'core.catalog.recommendedConnectors.changed',
          });
        case 'tooMany':
          throw refuse('failed_precondition', error.message, {
            code: 'core.catalog.recommendedConnectors.tooMany',
          });
      }
    }
    throw error;
  }
}

/**
 * Recommendations ask members to connect their own accounts, and the read
 * reports those accounts, so both operations follow the account connections
 * rollout as well as signing in.
 */
export async function accountConnectionsAvailable(
  session: WebCoreSession,
): Promise<boolean> {
  if (!signedIn(session)) return false;
  // Fail closed, as every availability predicate must: a flag service that
  // can't answer hides the operations rather than failing the connection.
  try {
    return await isMcpAccountConnectionsEnabledFor(
      await buildBrowserUserFeatureFlagContext(session.user),
    );
  } catch {
    return false;
  }
}

async function loadCandidates(
  session: WebCoreSession,
  params: CatalogRecommendedConnectorCandidatesParams,
): Promise<CatalogRecommendedConnectorCandidatesResult> {
  const [service, { prismaCapabilitySetupStore }] = await Promise.all([
    import('@/lib/capability-setup/service'),
    import('@/lib/capability-setup/prisma-store'),
  ]);
  try {
    return await service.listRecommendedConnectorCandidates(
      prismaCapabilitySetupStore,
      session.user.id,
      session.brandId,
      params,
    );
  } catch (error) {
    if (
      error instanceof service.CapabilitySetupError &&
      error.code === 'notFound'
    )
      throw refuse('not_found', error.message, {
        code: 'core.catalog.recommendedConnectors.notFound',
      });
    if (error instanceof service.RecommendedConnectorCandidatesError) {
      if (error.code === 'notEditor')
        throw refuse('permission_denied', error.message, {
          code: 'core.catalog.recommendedConnectors.notEditor',
        });
      throw refuse('invalid_argument', error.message);
    }
    throw error;
  }
}

const CANDIDATES = 'core.catalog.recommendedConnectors.candidates';
const LIST = 'core.catalog.recommendedConnectors.list';
const ORG_LIST = 'core.catalog.recommendedConnectors.organization.list';
const DISMISS = 'core.catalog.recommendedConnectors.dismiss';
const PROJECTS_UPDATE = 'core.catalog.recommendedConnectors.projects.update';
const dismissDefinition =
  CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS[DISMISS];
const projectsUpdateDefinition =
  CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS[PROJECTS_UPDATE];

export const WEB_CORE_RECOMMENDED_CONNECTORS_HANDLERS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  [CANDIDATES]: defineWebCoreOperation(
    CANDIDATES,
    CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS[CANDIDATES],
    ({ session, params }) => loadCandidates(session, params),
    accountConnectionsAvailable,
  ),
  [LIST]: defineWebCoreOperation(
    LIST,
    CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS[LIST],
    ({ session, params }) =>
      withStore((store, service) =>
        service.listRecommendedConnectors(
          store,
          session.user.id,
          session.brandId,
          params,
        ),
      ),
    accountConnectionsAvailable,
  ),
  [ORG_LIST]: defineWebCoreOperation(
    ORG_LIST,
    CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS[ORG_LIST],
    ({ session, params }) =>
      withOrganizationStore((store, service) =>
        service.listOrganizationRecommendedConnectors(
          store,
          session.user.id,
          params.organizationId,
          session.brandId,
          {
            ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
            ...(params.query === undefined ? {} : { query: params.query }),
            ...(params.serverKey === undefined
              ? {}
              : { serverKey: params.serverKey }),
            ...(params.projectsCursor === undefined
              ? {}
              : { projectsCursor: params.projectsCursor }),
          },
        ),
      ),
    accountConnectionsAvailable,
  ),
  [DISMISS]: defineWebCoreOperation(
    DISMISS,
    dismissDefinition,
    ({ session, params }) =>
      withStore((_store, service) =>
        service.withTransactionalIdempotency(
          session,
          { name: DISMISS, result: dismissDefinition.result },
          params._meta.idempotencyKey,
          params,
          (tx) =>
            service.dismissRecommendedConnector(
              storeOverride ??
                service.createPrismaRecommendedConnectorsStore(tx),
              session.user.id,
              params,
            ),
        ),
      ),
    accountConnectionsAvailable,
  ),
  [PROJECTS_UPDATE]: defineWebCoreOperation(
    PROJECTS_UPDATE,
    projectsUpdateDefinition,
    ({ session, params }) =>
      withOrganizationStore(async (store, service) => {
        await service.assertOrganizationRecommendedConnectorsAdmin(
          session.user.id,
          params.organizationId,
          store,
        );
        const { _meta, organizationId, ...input } = params;
        const saved = await service.withOrganizationRecommendationWriteGate(
          organizationId,
          () =>
            service.withTransactionalIdempotency(
              session,
              {
                name: PROJECTS_UPDATE,
                result: projectsUpdateDefinition.result,
              },
              _meta.idempotencyKey,
              { organizationId, brandId: session.brandId, ...input },
              async (tx) => ({
                item: await service.applyOrganizationRecommendedConnectorProjects(
                  orgStoreOverride ??
                    service.createPrismaOrganizationRecommendedConnectorsStore(
                      tx,
                    ),
                  session.user.id,
                  organizationId,
                  session.brandId,
                  input,
                ),
              }),
            ),
        );
        await service.assertOrganizationRecommendedConnectorsAdmin(
          session.user.id,
          params.organizationId,
          store,
        );
        return saved;
      }),
    accountConnectionsAvailable,
  ),
};
