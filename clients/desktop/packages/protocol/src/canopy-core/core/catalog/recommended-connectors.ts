import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import { CanopyJsonValueSchema } from '../../errors';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import {
  CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT,
  CapabilitySetupRecommendedConnectorItemSchema,
  CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LOGO_URL_MAX_LENGTH,
  CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_NAME_MAX_LENGTH,
  CapabilitySetupRecommendedConnectorRefSchema,
} from './capability-setup';
import { CATALOG_GRANTS } from './operations';

export const RECOMMENDED_CONNECTORS_LIST_ITEM_LIMIT = 200;
export const RECOMMENDED_CONNECTORS_SCOPE_LIMIT = 500;
export const RECOMMENDED_CONNECTORS_ACCOUNT_LIMIT = 64;
export const ORGANIZATION_RECOMMENDED_CONNECTOR_PROJECTS_MAX = 2048;
export const RECOMMENDED_CONNECTOR_PROJECT_CHANGES_MAX = 2048;

const OrganizationIdSchema = z.string().min(1).max(128);
const ProjectIdSchema = z.string().min(1).max(128);
const ScopeNameSchema = z.string().max(512);
const ServerKeySchema =
  CapabilitySetupRecommendedConnectorRefSchema.shape.serverKey;

export const RecommendedConnectorScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('organization'),
    organizationId: OrganizationIdSchema,
  }),
  z.strictObject({ kind: z.literal('project'), projectId: ProjectIdSchema }),
]);
export type RecommendedConnectorScope = z.output<
  typeof RecommendedConnectorScopeSchema
>;

export const RecommendedConnectorScopeEntrySchema = z.discriminatedUnion(
  'kind',
  [
    z
      .object({
        kind: z.literal('organization'),
        organizationId: OrganizationIdSchema,
        organizationName: ScopeNameSchema,
        dismissed: z.boolean(),
      })
      .catchall(CanopyJsonValueSchema),
    z
      .object({
        kind: z.literal('project'),
        projectId: ProjectIdSchema,
        projectName: ScopeNameSchema,
        organizationId: OrganizationIdSchema,
        dismissed: z.boolean(),
      })
      .catchall(CanopyJsonValueSchema),
  ],
);
export type RecommendedConnectorScopeEntry = z.output<
  typeof RecommendedConnectorScopeEntrySchema
>;

export const RecommendedConnectorAccountStateSchema = z.enum([
  'connected',
  'needsSignIn',
  'disabled',
  'unavailable',
]);

export const RecommendedConnectorAccountSchema = z
  .object({
    connectionId: z.string().min(1).max(128),
    configId: z.string().min(1).max(256),
    label: z.string().max(512).nullable(),
    isDefault: z.boolean(),
    state: RecommendedConnectorAccountStateSchema,
  })
  .catchall(CanopyJsonValueSchema);
export type RecommendedConnectorAccount = z.output<
  typeof RecommendedConnectorAccountSchema
>;

export const RecommendedConnectorListItemSchema = z
  .object({
    serverKey: ServerKeySchema,
    name: z
      .string()
      .max(CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_NAME_MAX_LENGTH),
    logoUrl: z
      .string()
      .max(CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LOGO_URL_MAX_LENGTH)
      .nullable(),
    desktopOnly: z.boolean(),
    scopes: z
      .array(RecommendedConnectorScopeEntrySchema)
      .min(1)
      .max(RECOMMENDED_CONNECTORS_SCOPE_LIMIT),
    accounts: z
      .array(RecommendedConnectorAccountSchema)
      .max(RECOMMENDED_CONNECTORS_ACCOUNT_LIMIT),
    hasUsableAccount: z.boolean(),
  })
  .catchall(CanopyJsonValueSchema);

export const OrganizationRecommendedConnectorProjectSchema = z
  .object({
    id: ProjectIdSchema,
    name: ScopeNameSchema,
  })
  .catchall(CanopyJsonValueSchema);
export type OrganizationRecommendedConnectorProject = z.output<
  typeof OrganizationRecommendedConnectorProjectSchema
>;

export const OrganizationRecommendedConnectorSchema = z
  .object({
    ref: CapabilitySetupRecommendedConnectorRefSchema,
    serverKey: ServerKeySchema,
    name: z
      .string()
      .max(CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_NAME_MAX_LENGTH),
    logoUrl: z
      .string()
      .max(CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LOGO_URL_MAX_LENGTH)
      .nullable(),
    desktopOnly: z.boolean(),
    available: z.boolean(),
    organizationDefault: z.boolean(),
    projects: z
      .array(OrganizationRecommendedConnectorProjectSchema)
      .max(ORGANIZATION_RECOMMENDED_CONNECTOR_PROJECTS_MAX),
    excludedProjects: z
      .array(OrganizationRecommendedConnectorProjectSchema)
      .max(ORGANIZATION_RECOMMENDED_CONNECTOR_PROJECTS_MAX),
    projectCount: z.number().int().min(0).optional(),
    affectedProjectsFingerprint: z.string().min(1).max(128).optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type OrganizationRecommendedConnector = z.output<
  typeof OrganizationRecommendedConnectorSchema
>;

const CODES = [
  'core.catalog.recommendedConnectors.notFound',
  'core.catalog.recommendedConnectors.notInForce',
  'core.catalog.recommendedConnectors.notEditor',
] as const;

const RECOMMENDED_CONNECTORS_PRE_EFFECT_CODES = [
  'core.catalog.recommendedConnectors.hostUnattached',
  'core.catalog.recommendedConnectors.accountMismatch',
] as const;

const MEMBER_CODES = [
  ...CODES,
  ...RECOMMENDED_CONNECTORS_PRE_EFFECT_CODES,
] as const;

export const RECOMMENDED_CONNECTOR_PROJECTS_CODES = [
  ...CODES,
  'core.catalog.recommendedConnectors.invalidServer',
  'core.catalog.recommendedConnectors.changed',
  'core.catalog.recommendedConnectors.tooMany',
] as const;

export const RECOMMENDED_CONNECTOR_CANDIDATES_PAGE_LIMIT = 50;

export const CatalogRecommendedConnectorsListParamsSchema = z.strictObject({
  organizationId: OrganizationIdSchema.optional(),
  projectId: ProjectIdSchema.optional(),
});

export const CatalogRecommendedConnectorsListResultSchema = z
  .object({
    items: z
      .array(RecommendedConnectorListItemSchema)
      .max(RECOMMENDED_CONNECTORS_LIST_ITEM_LIMIT),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogRecommendedConnectorsListResult = z.output<
  typeof CatalogRecommendedConnectorsListResultSchema
>;

export const CatalogRecommendedConnectorsDismissParamsSchema = z.strictObject({
  scope: RecommendedConnectorScopeSchema,
  serverKey: ServerKeySchema,
  dismissed: z.boolean(),
  _meta: CanopyRequestMetadataSchema.extend({
    idempotencyKey: z.string().min(1).max(512),
  }),
});

export const CatalogRecommendedConnectorsDismissResultSchema = z
  .object({
    scope: RecommendedConnectorScopeSchema,
    serverKey: ServerKeySchema,
    dismissed: z.boolean(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogRecommendedConnectorsDismissResult = z.output<
  typeof CatalogRecommendedConnectorsDismissResultSchema
>;

export const CatalogRecommendedConnectorCandidatesParamsSchema = z.strictObject(
  {
    scope: RecommendedConnectorScopeSchema,
    query: z
      .string()
      .max(CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_NAME_MAX_LENGTH)
      .optional(),
    cursor: z.string().min(1).max(256).optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(RECOMMENDED_CONNECTOR_CANDIDATES_PAGE_LIMIT)
      .optional(),
  },
);
export type CatalogRecommendedConnectorCandidatesParams = z.output<
  typeof CatalogRecommendedConnectorCandidatesParamsSchema
>;

export const CatalogRecommendedConnectorCandidatesResultSchema = z
  .object({
    items: z
      .array(CapabilitySetupRecommendedConnectorItemSchema)
      .max(RECOMMENDED_CONNECTOR_CANDIDATES_PAGE_LIMIT),
    nextCursor: z.string().min(1).max(256).nullable(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogRecommendedConnectorCandidatesResult = z.output<
  typeof CatalogRecommendedConnectorCandidatesResultSchema
>;

export const CatalogOrganizationRecommendedConnectorsListParamsSchema =
  z.strictObject({
    organizationId: OrganizationIdSchema,
    cursor: z.string().min(1).max(256).optional(),
    query: z.string().max(128).optional(),
    serverKey: ServerKeySchema.optional(),
    projectsCursor: z.string().min(1).max(256).optional(),
  });
export type CatalogOrganizationRecommendedConnectorsListParams = z.output<
  typeof CatalogOrganizationRecommendedConnectorsListParamsSchema
>;

export const CatalogOrganizationRecommendedConnectorsListResultSchema = z
  .object({
    organizationId: OrganizationIdSchema,
    items: z
      .array(OrganizationRecommendedConnectorSchema)
      .max(RECOMMENDED_CONNECTORS_LIST_ITEM_LIMIT),
    organizationDefaultCount: z
      .number()
      .int()
      .min(0)
      .max(CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT)
      .optional(),
    nextCursor: z.string().min(1).max(256).nullable().optional(),
    totalCount: z.number().int().min(0).optional(),
    nextProjectsCursor: z.string().min(1).max(256).nullable().optional(),
    affectedProjectsFingerprint: z.string().min(1).max(128).optional(),
    visibleProjectsFingerprint: z.string().min(1).max(128).optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogOrganizationRecommendedConnectorsListResult = z.output<
  typeof CatalogOrganizationRecommendedConnectorsListResultSchema
>;

export const CatalogRecommendedConnectorProjectsUpdateParamsSchema =
  z.strictObject({
    organizationId: OrganizationIdSchema,
    serverKey: ServerKeySchema,
    everyProject: z.boolean(),
    expectedEveryProject: z.boolean(),
    changes: z
      .array(
        z.strictObject({
          projectId: ProjectIdSchema,
          recommend: z.boolean(),
          recommending: z.boolean(),
        }),
      )
      .max(RECOMMENDED_CONNECTOR_PROJECT_CHANGES_MAX),
    applyEveryVisibleProject: z.boolean().optional(),
    removeEverywhere: z.boolean().optional(),
    expectedAffectedProjectsFingerprint: z.string().min(1).max(128).optional(),
    expectedVisibleProjectsFingerprint: z.string().min(1).max(128).optional(),
    _meta: CanopyRequestMetadataSchema.extend({
      idempotencyKey: z.string().min(1).max(512),
    }),
  });
export type CatalogRecommendedConnectorProjectsUpdateParams = z.output<
  typeof CatalogRecommendedConnectorProjectsUpdateParamsSchema
>;

export const CatalogRecommendedConnectorProjectsUpdateResultSchema = z
  .object({
    item: OrganizationRecommendedConnectorSchema.nullable(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogRecommendedConnectorProjectsUpdateResult = z.output<
  typeof CatalogRecommendedConnectorProjectsUpdateResultSchema
>;

const RELAYED_PROJECTS_CODES = [
  ...RECOMMENDED_CONNECTOR_PROJECTS_CODES,
  ...RECOMMENDED_CONNECTORS_PRE_EFFECT_CODES,
] as const;

export const CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.recommendedConnectors.list': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogRecommendedConnectorsListParamsSchema,
      result: CatalogRecommendedConnectorsListResultSchema,
      error: inherentOperationErrorSchema(MEMBER_CODES),
    }),
    'core.catalog.recommendedConnectors.candidates': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogRecommendedConnectorCandidatesParamsSchema,
      result: CatalogRecommendedConnectorCandidatesResultSchema,
      error: inherentOperationErrorSchema(MEMBER_CODES),
    }),
    'core.catalog.recommendedConnectors.organization.list': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogOrganizationRecommendedConnectorsListParamsSchema,
      result: CatalogOrganizationRecommendedConnectorsListResultSchema,
      error: inherentOperationErrorSchema(RELAYED_PROJECTS_CODES),
    }),
  });

export const CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.recommendedConnectors.dismiss': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogRecommendedConnectorsDismissParamsSchema,
      result: CatalogRecommendedConnectorsDismissResultSchema,
      error: keyedOperationErrorSchema(MEMBER_CODES),
    }),
    'core.catalog.recommendedConnectors.projects.update':
      defineCanopyInstruction({
        plane: 'core',
        domain: 'catalog',
        version: 1,
        placement: 'core-only',
        idempotency: 'keyed',
        requiredGrants: [CATALOG_GRANTS.write],
        params: CatalogRecommendedConnectorProjectsUpdateParamsSchema,
        result: CatalogRecommendedConnectorProjectsUpdateResultSchema,
        error: keyedOperationErrorSchema(RELAYED_PROJECTS_CODES),
      }),
  });
