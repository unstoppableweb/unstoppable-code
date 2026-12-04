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
  CapabilitySetupRecommendedConnectorItemSchema,
  CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LOGO_URL_MAX_LENGTH,
  CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_NAME_MAX_LENGTH,
  CapabilitySetupRecommendedConnectorRefSchema,
} from './capability-setup';
import { CATALOG_GRANTS } from './operations';

// ---------------------------------------------------------------------------
// What an organization recommends to the signed-in member (CAN-8460).
//
// A recommendation is advice: it never loads an account into a chat. The
// member read says which servers are recommended to them, where (the whole
// organization or one project), whether they set it aside with Not now, and
// which of their own accounts could serve it. Not now is stored hosted, per
// member, scope and server, so it follows the member to every device.
//
// Served by the web core only. The desktop core does not install these
// operations and answers capability_unavailable; desktop main reads them from
// the web core.
// ---------------------------------------------------------------------------

/** Most servers one member read returns. */
export const RECOMMENDED_CONNECTORS_LIST_ITEM_LIMIT = 200;
/** Most scopes one recommended server is listed under. */
export const RECOMMENDED_CONNECTORS_SCOPE_LIMIT = 500;
/** Most of the member's own accounts listed for one server. */
export const RECOMMENDED_CONNECTORS_ACCOUNT_LIMIT = 64;

const OrganizationIdSchema = z.string().min(1).max(128);
const ProjectIdSchema = z.string().min(1).max(128);
const ScopeNameSchema = z.string().max(512);
const ServerKeySchema =
  CapabilitySetupRecommendedConnectorRefSchema.shape.serverKey;

/** Where a recommendation applies: the whole organization or one project. */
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

/** A scope as the member read reports it, with names and Not now. */
export const RecommendedConnectorScopeEntrySchema = z.discriminatedUnion(
  'kind',
  [
    z
      .object({
        kind: z.literal('organization'),
        organizationId: OrganizationIdSchema,
        organizationName: ScopeNameSchema,
        /** The member chose Not now for this server here. */
        dismissed: z.boolean(),
      })
      .catchall(CanopyJsonValueSchema),
    z
      .object({
        kind: z.literal('project'),
        projectId: ProjectIdSchema,
        projectName: ScopeNameSchema,
        organizationId: OrganizationIdSchema,
        /** The member chose Not now for this server here. */
        dismissed: z.boolean(),
      })
      .catchall(CanopyJsonValueSchema),
  ],
);
export type RecommendedConnectorScopeEntry = z.output<
  typeof RecommendedConnectorScopeEntrySchema
>;

/**
 * One of the member's accounts for a server, and whether a chat could use it:
 *
 * - `connected`: signed in and usable.
 * - `needsSignIn`: the account exists but must sign in (again).
 * - `disabled`: the member turned the account off.
 * - `unavailable`: the brand the account was made under no longer lists the
 *   server, so the proxy refuses it.
 */
export const RecommendedConnectorAccountStateSchema = z.enum([
  'connected',
  'needsSignIn',
  'disabled',
  'unavailable',
]);
export type RecommendedConnectorAccountState = z.output<
  typeof RecommendedConnectorAccountStateSchema
>;

export const RecommendedConnectorAccountSchema = z
  .object({
    connectionId: z.string().min(1).max(128),
    configId: z.string().min(1).max(256),
    /** The account's label or display name, if it has one. */
    label: z.string().max(512).nullable(),
    /** The member's default account for this server. */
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
    /** Whether the catalog marks the server desktop-only. */
    desktopOnly: z.boolean(),
    /** Where it is recommended to the member; never empty. */
    scopes: z
      .array(RecommendedConnectorScopeEntrySchema)
      .min(1)
      .max(RECOMMENDED_CONNECTORS_SCOPE_LIMIT),
    accounts: z
      .array(RecommendedConnectorAccountSchema)
      .max(RECOMMENDED_CONNECTORS_ACCOUNT_LIMIT),
    /** Whether any of `accounts` is `connected`. */
    hasUsableAccount: z.boolean(),
  })
  .catchall(CanopyJsonValueSchema);
export type RecommendedConnectorListItem = z.output<
  typeof RecommendedConnectorListItemSchema
>;

const CODES = [
  'core.catalog.recommendedConnectors.notFound',
  'core.catalog.recommendedConnectors.notInForce',
  'core.catalog.recommendedConnectors.notEditor',
] as const;

/** Most catalog servers one candidates page returns. */
export const RECOMMENDED_CONNECTOR_CANDIDATES_PAGE_LIMIT = 50;

// --- core.catalog.recommendedConnectors.list -------------------------------

/**
 * Optional filters. With `projectId`, only that project's scopes and its
 * organization's are returned, and an organization recommendation the project
 * switched off or already serves through a shared connection is left out.
 */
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

// --- core.catalog.recommendedConnectors.dismiss ----------------------------

/**
 * Sets or clears the caller's own Not now for one server in one scope.
 * Setting it needs the recommendation to be in force there; clearing it
 * always succeeds.
 */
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

// --- core.catalog.recommendedConnectors.candidates --------------------------

/**
 * The catalog servers an editor may recommend for a scope (phase 03's admin
 * Add flow): active for the request's brand and connectable through hosted
 * sign-in, the same rule a setup write checks for a newly added key. Kept out
 * of the setup results, so their size stays within older readers' limits.
 */
export const CatalogRecommendedConnectorCandidatesParamsSchema = z.strictObject(
  {
    scope: RecommendedConnectorScopeSchema,
    /** Case-insensitive match on the server's name or key. */
    query: z
      .string()
      .max(CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_NAME_MAX_LENGTH)
      .optional(),
    /** `nextCursor` from the previous page. */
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
    /** Sorted by name, then key; every item is `available`. */
    items: z
      .array(CapabilitySetupRecommendedConnectorItemSchema)
      .max(RECOMMENDED_CONNECTOR_CANDIDATES_PAGE_LIMIT),
    /** Pass back as `cursor` for the next page; null on the last. */
    nextCursor: z.string().min(1).max(256).nullable(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogRecommendedConnectorCandidatesResult = z.output<
  typeof CatalogRecommendedConnectorCandidatesResultSchema
>;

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
      error: inherentOperationErrorSchema(CODES),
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
      error: inherentOperationErrorSchema(CODES),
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
      error: keyedOperationErrorSchema(CODES),
    }),
  });
