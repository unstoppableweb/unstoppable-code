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

async function loadRecommendations() {
  const [service, store, idempotency] = await Promise.all([
    import('@/lib/capability-setup/recommended-connectors'),
    import('@/lib/capability-setup/prisma-store'),
    import('@/lib/web-core/idempotency'),
  ]);
  return { ...service, ...store, ...idempotency };
}

let storeOverride: RecommendedConnectorsStore | null = null;

export function setRecommendedConnectorsStoreForTests(
  store: RecommendedConnectorsStore | null,
): void {
  storeOverride = store;
}

type Recommendations = Awaited<ReturnType<typeof loadRecommendations>>;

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
const DISMISS = 'core.catalog.recommendedConnectors.dismiss';
const dismissDefinition =
  CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS[DISMISS];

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
};
