import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
  CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_CAPABILITY_SETUP_QUERY_DEFINITIONS,
  CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS,
  CatalogOrganizationDefaultsGetResultSchema,
  CatalogOrganizationDefaultsUpdateResultSchema,
  CatalogProjectSetupUpdateResultSchema,
  CatalogRecommendedConnectorProjectsUpdateResultSchema,
  CatalogOrganizationRecommendedConnectorsListResultSchema,
  CatalogProjectSetupGetResultSchema,
  CatalogRecommendedConnectorCandidatesResultSchema,
  type CanopyOperationCode,
  type CanopyOperationName,
} from '@canopy/protocol/canopy-core';

/**
 * CAN-9911: one call relayed to the hosted web core with the daemon's cloud
 * credential, after the caller, credential and account checks. The codes are
 * the operation's own pre-effect decline codes.
 */
export interface CapabilitySetupRelayCall {
  readonly method: CanopyOperationName;
  readonly params: Record<string, unknown>;
  readonly context: CanopyHandlerContext;
  readonly codes: CapabilitySetupRelayCodes;
  /**
   * `keyed`: an instruction, so a reply lost after it was sent is an unknown
   * outcome retried with the same idempotency key.
   */
  readonly idempotency: 'keyed' | 'none';
}

export interface CapabilitySetupRelayCodes {
  readonly hostUnattached:
    | 'core.catalog.capabilitySetup.hostUnattached'
    | 'core.catalog.recommendedConnectors.hostUnattached';
  readonly accountMismatch: CanopyOperationCode;
}

export type CapabilitySetupRelay = (
  call: CapabilitySetupRelayCall,
) => Promise<unknown>;

const SETUP: CapabilitySetupRelayCodes = {
  hostUnattached: 'core.catalog.capabilitySetup.hostUnattached',
  accountMismatch: 'core.catalog.capabilitySetup.accountMismatch',
};
const RECOMMENDED: CapabilitySetupRelayCodes = {
  hostUnattached: 'core.catalog.recommendedConnectors.hostUnattached',
  accountMismatch: 'core.catalog.recommendedConnectors.accountMismatch',
};

/**
 * The organization capability setup reads core-daemon relays (CAN-9911): the
 * Project defaults page (CAN-6237), the project setup panel (CAN-6239), the
 * admin recommended-connector pages (CAN-8460) and the capability service.
 */
export const CAPABILITY_SETUP_RELAY_QUERY_DEFINITIONS = {
  ...CORE_CATALOG_CAPABILITY_SETUP_QUERY_DEFINITIONS,
  'core.catalog.recommendedConnectors.candidates':
    CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS[
      'core.catalog.recommendedConnectors.candidates'
    ],
  'core.catalog.recommendedConnectors.organization.list':
    CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS[
      'core.catalog.recommendedConnectors.organization.list'
    ],
};

/** The organization-admin writes core-daemon relays (CAN-9911). */
export const CAPABILITY_SETUP_RELAY_INSTRUCTION_DEFINITIONS = {
  'core.catalog.organizationDefaults.update':
    CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS[
      'core.catalog.organizationDefaults.update'
    ],
  'core.catalog.projectSetup.update':
    CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS[
      'core.catalog.projectSetup.update'
    ],
  'core.catalog.recommendedConnectors.projects.update':
    CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS[
      'core.catalog.recommendedConnectors.projects.update'
    ],
};

/**
 * The binding is host-reserved: the web core gets only the request's own
 * idempotency key, and serves its session's account without the name.
 */
function withoutBinding<P extends { readonly _meta: Record<string, unknown> }>(
  params: P,
): Record<string, unknown> {
  return {
    ...params,
    _meta: Object.fromEntries(
      Object.entries(params._meta).filter(
        ([key]) => key !== 'expectedCloudAccountId',
      ),
    ),
  };
}

/**
 * Each read is sent as the caller sent it. The web core decides membership
 * and admin rights on every call; the daemon only relays and parses.
 */
export function createCapabilitySetupRelayHandlers(
  relay: CapabilitySetupRelay,
): {
  queries: CanopyDispatcherHandlerMap<
    typeof CAPABILITY_SETUP_RELAY_QUERY_DEFINITIONS
  >;
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CAPABILITY_SETUP_RELAY_INSTRUCTION_DEFINITIONS
  >;
} {
  return {
    queries: {
      'core.catalog.organizationDefaults.get': async (params, context) =>
        CatalogOrganizationDefaultsGetResultSchema.parse(
          await relay({
            method: 'core.catalog.organizationDefaults.get',
            params,
            context,
            codes: SETUP,
            idempotency: 'none',
          }),
        ),
      'core.catalog.projectSetup.get': async (params, context) =>
        CatalogProjectSetupGetResultSchema.parse(
          await relay({
            method: 'core.catalog.projectSetup.get',
            params,
            context,
            codes: SETUP,
            idempotency: 'none',
          }),
        ),
      'core.catalog.recommendedConnectors.candidates': async (
        params,
        context,
      ) =>
        CatalogRecommendedConnectorCandidatesResultSchema.parse(
          await relay({
            method: 'core.catalog.recommendedConnectors.candidates',
            params,
            context,
            codes: RECOMMENDED,
            idempotency: 'none',
          }),
        ),
      'core.catalog.recommendedConnectors.organization.list': async (
        params,
        context,
      ) =>
        CatalogOrganizationRecommendedConnectorsListResultSchema.parse(
          await relay({
            method: 'core.catalog.recommendedConnectors.organization.list',
            params,
            context,
            codes: RECOMMENDED,
            idempotency: 'none',
          }),
        ),
    },
    // Keyed org-admin writes. The web core keeps the admin and editor
    // checks and the revision fence; the daemon caches no role.
    instructions: {
      'core.catalog.organizationDefaults.update': async (params, context) =>
        CatalogOrganizationDefaultsUpdateResultSchema.parse(
          await relay({
            method: 'core.catalog.organizationDefaults.update',
            params: withoutBinding(params),
            context,
            codes: SETUP,
            idempotency: 'keyed',
          }),
        ),
      'core.catalog.projectSetup.update': async (params, context) =>
        CatalogProjectSetupUpdateResultSchema.parse(
          await relay({
            method: 'core.catalog.projectSetup.update',
            params: withoutBinding(params),
            context,
            codes: SETUP,
            idempotency: 'keyed',
          }),
        ),
      'core.catalog.recommendedConnectors.projects.update': async (
        params,
        context,
      ) =>
        CatalogRecommendedConnectorProjectsUpdateResultSchema.parse(
          await relay({
            method: 'core.catalog.recommendedConnectors.projects.update',
            params: withoutBinding(params),
            context,
            codes: RECOMMENDED,
            idempotency: 'keyed',
          }),
        ),
    },
  };
}
