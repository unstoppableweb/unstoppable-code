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

// ---------------------------------------------------------------------------
// What an organization recommends to the signed-in member (CAN-8460).
//
// A recommendation is advice: it never loads an account into a chat. The
// member read says which servers are recommended to them, where (the whole
// organization or one project), whether they set it aside with Not now, and
// which of their own accounts could serve it. Not now is stored hosted, per
// member, scope and server, so it follows the member to every device.
//
// Admin management (`organization.list` and `projects.update`) mirrors
// `core.integration.sharedConnection.{list,projects.update}`: owners and
// admins see every recommended connector across the organization and its
// active organization-visible projects, and update every-project or chosen
// project scope in one transaction.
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
/** Most active projects one recommended connector's project lists carry. */
export const ORGANIZATION_RECOMMENDED_CONNECTOR_PROJECTS_MAX = 2048;
/** Most per-project changes one recommended connector projects update accepts. */
export const RECOMMENDED_CONNECTOR_PROJECT_CHANGES_MAX = 2048;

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

/** An active, organization-visible project named on an admin recommendation row. */
export const OrganizationRecommendedConnectorProjectSchema = z
  .object({
    id: ProjectIdSchema,
    name: ScopeNameSchema,
  })
  .catchall(CanopyJsonValueSchema);
export type OrganizationRecommendedConnectorProject = z.output<
  typeof OrganizationRecommendedConnectorProjectSchema
>;

/**
 * One recommended connector as organization owners and admins see it across
 * the organization and its active, organization-visible projects.
 */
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
    /** Whether it is in the organization's default recommendations (every project). */
    organizationDefault: z.boolean(),
    /**
     * Active, organization-visible projects where this connector is currently
     * recommended (inherited and not switched off, or added to that project).
     */
    projects: z
      .array(OrganizationRecommendedConnectorProjectSchema)
      .max(ORGANIZATION_RECOMMENDED_CONNECTOR_PROJECTS_MAX),
    /**
     * For an organization default, active organization-visible projects that
     * switched it off. Empty when not a default.
     */
    excludedProjects: z
      .array(OrganizationRecommendedConnectorProjectSchema)
      .max(ORGANIZATION_RECOMMENDED_CONNECTOR_PROJECTS_MAX),
    /** Total active, organization-visible projects currently recommending this connector. */
    projectCount: z.number().int().min(0).optional(),
    /**
     * Server-issued fingerprint of the complete active, organization-visible
     * project set currently recommending this connector (plus whether it is an
     * organization default). Returned for safe atomic removal even above 2,048
     * affected projects.
     */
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

/**
 * CAN-9911: codes a core that relays these operations with its own cloud
 * credential (core-daemon) answers before any cloud call. `hostUnattached`:
 * this host has no cloud endpoint or provisioned credential, the cloud does
 * not serve the operation, or the caller is not the launching desktop's
 * proven peer. `accountMismatch`: the credential is not the account the
 * caller expected (`_meta.expectedCloudAccountId`). Both are safe to run
 * again elsewhere; nothing was sent.
 */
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
  /** Newly added server is not in the brand's hosted-connectable catalog. */
  'core.catalog.recommendedConnectors.invalidServer',
  /**
   * The organization default or a changed project's recommendation state moved
   * since the caller read it; nothing was written.
   */
  'core.catalog.recommendedConnectors.changed',
  /**
   * The update would put more than the maximum recommended connectors in the
   * organization's defaults or in a project's setup.
   */
  'core.catalog.recommendedConnectors.tooMany',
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

// --- core.catalog.recommendedConnectors.organization.list ------------------

/**
 * Admin read: every recommended connector in force for the organization or
 * any of its active, organization-visible projects, with where each is
 * recommended and excluded. Owners and admins only.
 */
export const CatalogOrganizationRecommendedConnectorsListParamsSchema =
  z.strictObject({
    organizationId: OrganizationIdSchema,
    /**
     * Snapshot-bound cursor returned as `nextCursor` to read additional pages
     * of recommended connectors in overview mode. Cannot be combined with
     * `serverKey` or `projectsCursor`.
     */
    cursor: z.string().min(1).max(256).optional(),
    /**
     * Optional case-insensitive filter matching connector name or server key
     * across the full organization overview before pagination. Cannot be
     * combined with `serverKey` or `projectsCursor`.
     */
    query: z.string().max(128).optional(),
    /**
     * Optional server key filter. When supplied, returns at most that single
     * connector and allows paginating its complete active project membership
     * via `projectsCursor`.
     */
    serverKey: ServerKeySchema.optional(),
    /**
     * Snapshot-bound cursor returned as `nextProjectsCursor` to read
     * additional active, organization-visible projects recommending
     * `serverKey`. Requires `serverKey`.
     */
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
    /** Total number of organization-wide default recommended connectors. */
    organizationDefaultCount: z
      .number()
      .int()
      .min(0)
      .max(CAPABILITY_SETUP_RECOMMENDED_CONNECTOR_LIMIT)
      .optional(),
    /**
     * When `serverKey` was requested, cursor for the next page of active,
     * organization-visible projects recommending it, or null when complete.
     */
    /**
     * In overview mode (no `serverKey`), snapshot-bound cursor for the next
     * page of recommended connectors, or null when complete.
     */
    nextCursor: z.string().min(1).max(256).nullable().optional(),
    /** Total number of matching recommended connectors across all pages. */
    totalCount: z.number().int().min(0).optional(),
    nextProjectsCursor: z.string().min(1).max(256).nullable().optional(),
    /**
     * When `serverKey` was requested, server-issued fingerprint of the complete
     * active, organization-visible project set currently recommending it (even
     * when it is not yet recommended anywhere and `items` is empty).
     */
    affectedProjectsFingerprint: z.string().min(1).max(128).optional(),
    /**
     * Server-issued fingerprint of the complete set of active,
     * organization-visible projects at read time. Callers pass this back as
     * expectedVisibleProjectsFingerprint when enabling everyProject so a
     * newly created project cannot be silently excluded.
     */
    visibleProjectsFingerprint: z.string().min(1).max(128).optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogOrganizationRecommendedConnectorsListResult = z.output<
  typeof CatalogOrganizationRecommendedConnectorsListResultSchema
>;

// --- core.catalog.recommendedConnectors.projects.update --------------------

/**
 * Sets where one connector is recommended across the organization: every
 * project (the organization's default, new ones included) or only chosen
 * projects, with the caller's per-project changes, in one transaction.
 * Mirrors `core.integration.sharedConnection.projects.update`.
 */
export const CatalogRecommendedConnectorProjectsUpdateParamsSchema =
  z.strictObject({
    organizationId: OrganizationIdSchema,
    serverKey: ServerKeySchema,
    /** True for every project, new ones included; false for chosen ones. */
    everyProject: z.boolean(),
    /** Whether it was an organization default when the caller read it. */
    expectedEveryProject: z.boolean(),
    /** The projects the caller changed; every other project keeps its state. */
    changes: z
      .array(
        z.strictObject({
          projectId: ProjectIdSchema,
          /** Whether the project should recommend it. */
          recommend: z.boolean(),
          /** Whether it recommended it when the caller read it. */
          recommending: z.boolean(),
        }),
      )
      .max(RECOMMENDED_CONNECTOR_PROJECT_CHANGES_MAX),
    /**
     * When true (only valid with `everyProject: false`), verifies under the
     * write lock that every active, organization-visible project currently
     * recommending `serverKey` is explicitly turned off in `changes`; refuses
     * with `core.catalog.recommendedConnectors.changed` otherwise so the caller
     * can refresh and reconfirm removal.
     */
    /**
     * When true (only valid with `everyProject: true` and
     * `expectedVisibleProjectsFingerprint`), applies the recommendation to
     * every active, organization-visible project except the exclusions listed
     * in `changes`, supporting organizations with more than 2,048 projects.
     */
    applyEveryVisibleProject: z.boolean().optional(),
    removeEverywhere: z.boolean().optional(),
    /**
     * Server-issued affectedProjectsFingerprint observed before confirming
     * removeEverywhere: true. When supplied, the server verifies it under the
     * write lock and atomically removes the recommendation from every active,
     * organization-visible project (even above 2,048) without requiring all
     * project IDs in changes.
     */
    expectedAffectedProjectsFingerprint: z.string().min(1).max(128).optional(),
    /**
     * Server-issued visibleProjectsFingerprint observed when opening the
     * project picker. When supplied, the server verifies under the write lock
     * that the active, organization-visible project set has not changed;
     * refuses with core.catalog.recommendedConnectors.changed otherwise.
     */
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
    /**
     * The updated recommendation row, or null when it is no longer an
     * organization default and no active organization-visible project
     * recommends it.
     */
    item: OrganizationRecommendedConnectorSchema.nullable(),
  })
  .catchall(CanopyJsonValueSchema);
export type CatalogRecommendedConnectorProjectsUpdateResult = z.output<
  typeof CatalogRecommendedConnectorProjectsUpdateResultSchema
>;

/** CAN-9911: the admin operations a relaying core (core-daemon) serves. */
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
