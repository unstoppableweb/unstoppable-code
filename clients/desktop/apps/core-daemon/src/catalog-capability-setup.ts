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

export interface CapabilitySetupRelayCall {
  readonly method: CanopyOperationName;
  readonly params: Record<string, unknown>;
  readonly context: CanopyHandlerContext;
  readonly codes: CapabilitySetupRelayCodes;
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
