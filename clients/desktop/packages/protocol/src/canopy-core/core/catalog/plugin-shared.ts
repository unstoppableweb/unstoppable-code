import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyUnkeyedInstructionRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  type CanopyInstructionDefinition,
  type CanopyQueryDefinition,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyRetryDirectiveSchema,
  type CanopyErrorPayload,
} from '../../errors';
import { inherentOperationErrorSchema } from '../shared';

export const CORE_CATALOG_PLUGIN_SHARED_WRITE_GRANT = {
  write: 'core.catalog.plugin.shared.write',
} as const;

/**
 * Shared-plugin list and get are authenticated cloud reads made with the
 * daemon's cloud credential, so they take their own grant rather than the
 * catalog read every same-user peer holds. The daemon gives it, like the
 * write grant, only to the launching desktop's proven peer (CAN-9911).
 */
export const CORE_CATALOG_PLUGIN_SHARED_READ_GRANT = {
  read: 'core.catalog.plugin.shared.read',
} as const;

const SHARED_PLUGIN_ERROR_CODES = [
  'core.catalog.plugin.shared.notFound',
  'core.catalog.plugin.shared.cloudUnavailable',
  'core.catalog.plugin.shared.capabilityUnavailable',
  'core.catalog.plugin.shared.invalidRequest',
  'core.catalog.plugin.shared.hostUnattached',
  'core.catalog.plugin.shared.failed',
  /**
   * CAN-9911: the daemon's provisioned cloud account is not the account the
   * caller expected (`_meta.expectedCloudAccountId`); refused before any
   * cloud call.
   */
  'core.catalog.plugin.shared.accountMismatch',
] as const;

const IdSchema = z.string().min(1).max(512);
const RemoteIdSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[a-z0-9][a-z0-9-]*$/);
const ShareScopeSchema = z.enum(['private', 'team', 'organization']);
// An HTTP entity tag as an If-None-Match / ETag header value: visible ASCII,
// no leading or trailing space (CAN-9911 list conditional cache).
const EntityTagSchema = z
  .string()
  .max(512)
  .regex(/^[!-~](?:[ -~]*[!-~])?$/);

export const CORE_CATALOG_PLUGIN_SHARED_OPERATIONS = [
  'core.catalog.plugin.shared.list',
  'core.catalog.plugin.shared.get',
  'core.catalog.plugin.shared.create',
  'core.catalog.plugin.shared.update',
  'core.catalog.plugin.shared.delete',
  'core.catalog.plugin.shared.publishToPublic',
  'core.catalog.plugin.shared.revokePublic',
] as const;

export const PluginSharedListParamsSchema = z.strictObject({
  createdBy: z.enum(['me', 'anyone']).optional(),
  query: z.string().max(512).optional(),
  shareScope: z.enum(['private', 'organization']).optional(),
  organizationId: IdSchema.optional(),
  // The lane's cached ETag: the daemon sends it as If-None-Match and answers
  // `{ notModified: true }` when the cloud replies 304.
  ifNoneMatch: EntityTagSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type PluginSharedListParams = z.output<
  typeof PluginSharedListParamsSchema
>;

export const PluginSharedGetParamsSchema = z.strictObject({
  remoteId: RemoteIdSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type PluginSharedGetParams = z.output<
  typeof PluginSharedGetParamsSchema
>;

const SharedMutationFields = {
  ref: z.unknown(),
  name: z.string().min(1).max(256),
  description: z.string().max(2000).nullable().optional(),
  shareScope: ShareScopeSchema.optional(),
  teamId: IdSchema.optional(),
  organizationId: IdSchema.optional(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
};

export const PluginSharedCreateParamsSchema =
  z.strictObject(SharedMutationFields);
export type PluginSharedCreateParams = z.output<
  typeof PluginSharedCreateParamsSchema
>;

export const PluginSharedUpdateParamsSchema = z.strictObject({
  remoteId: RemoteIdSchema,
  ...SharedMutationFields,
});
export type PluginSharedUpdateParams = z.output<
  typeof PluginSharedUpdateParamsSchema
>;

const RemoteIdActionParamsSchema = z.strictObject({
  remoteId: RemoteIdSchema,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});

export const PluginSharedDeleteParamsSchema = RemoteIdActionParamsSchema;
export type PluginSharedDeleteParams = z.output<
  typeof PluginSharedDeleteParamsSchema
>;

export const PluginSharedPublishToPublicParamsSchema =
  RemoteIdActionParamsSchema;
export type PluginSharedPublishToPublicParams = z.output<
  typeof PluginSharedPublishToPublicParamsSchema
>;

export const PluginSharedRevokePublicParamsSchema = RemoteIdActionParamsSchema;
export type PluginSharedRevokePublicParams = z.output<
  typeof PluginSharedRevokePublicParamsSchema
>;

const QueryErrorSchema = inherentOperationErrorSchema(
  SHARED_PLUGIN_ERROR_CODES,
);
const NonIdempotentRetryDirectiveSchema = z.discriminatedUnion('kind', [
  CanopyRetryDirectiveSchema.options[0],
  CanopyRetryDirectiveSchema.options[3],
]);
const InstructionErrorSchema: z.ZodType<CanopyErrorPayload> =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(SHARED_PLUGIN_ERROR_CODES).optional(),
    retry: NonIdempotentRetryDirectiveSchema,
  });

// ---- Results: what the cloud plugin registry returns today (CAN-9911) ----
//
// Objects strip unknown keys so a newer cloud can add fields; a payload that
// is missing or mistypes a field the clients read is refused by the daemon.
// Display text is not length-capped here: the cloud owns those limits and an
// older row must not fail a whole list (the daemon caps the body at 5 MiB).

const TextSchema = z.string();
const RefTextSchema = z.string().min(1);
const NullableTextSchema = TextSchema.nullable();
const OwnerShape = {
  id: IdSchema.regex(/\S/),
  name: NullableTextSchema,
  slug: NullableTextSchema.optional(),
};

// The stored ref as the cloud returns it (`ShareablePluginRef`). Unlike the
// request-side catalog ref, it strips unknown keys and carries no length caps:
// the cloud normalizer has none, and the guard it replaces had none.
const RefSourceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('builtin'), id: RefTextSchema }),
  z.object({ type: z.literal('github'), repo: RefTextSchema }),
]);
const MarketplaceRefShape = {
  marketplace: RefSourceSchema,
  plugin_name: RefTextSchema,
};

// Public link state of a shared plugin (`SharedPluginPublicShareInfo`).
const PublicShareSchema = z.object({
  externalId: IdSchema,
  pinnedRefKey: TextSchema,
  upToDate: z.boolean(),
  sharePath: IdSchema,
  createdAt: TextSchema,
  updatedAt: TextSchema,
});
export type PluginSharedPublicShare = z.output<typeof PublicShareSchema>;

/** One shared plugin registry row (`SharedPluginSummary`/`SharedPluginDetail`). */
export const PluginSharedSummarySchema = z.object({
  canUpdate: z.boolean().optional(),
  canDelete: z.boolean().optional(),
  // `ResourceOwner`, as the cloud reports it.
  owner: z.discriminatedUnion('type', [
    z.object({ type: z.literal('system') }),
    z.object({ type: z.literal('user'), ...OwnerShape }),
    z.object({
      type: z.literal('team'),
      ...OwnerShape,
      organization: z.object({ id: OwnerShape.id, name: NullableTextSchema }),
    }),
    z.object({ type: z.literal('organization'), ...OwnerShape }),
  ]),
  shareScope: ShareScopeSchema,
  createdBy: z.object({ id: IdSchema, name: NullableTextSchema }),
  externalId: IdSchema,
  refKey: TextSchema,
  ref: z.discriminatedUnion('type', [
    z.object({
      type: z.literal('skill'),
      source: RefSourceSchema,
      skill_name: RefTextSchema,
    }),
    z.object({ type: z.literal('plugin'), ...MarketplaceRefShape }),
    z.object({ type: z.literal('claude_plugin'), ...MarketplaceRefShape }),
    z.object({
      type: z.literal('codex_plugin'),
      marketplace: z.object({
        type: z.literal('codex-builtin'),
        id: RefTextSchema,
      }),
      plugin_name: RefTextSchema,
    }),
  ]),
  name: TextSchema,
  description: NullableTextSchema,
  marketplaceOrigin: TextSchema,
  createdAt: TextSchema,
  updatedAt: TextSchema,
  publicShare: PublicShareSchema.nullable().optional(),
});
export type PluginSharedSummary = z.output<typeof PluginSharedSummarySchema>;
export type PluginSharedGetResult = PluginSharedSummary;
export type PluginSharedCreateResult = PluginSharedSummary;
export type PluginSharedUpdateResult = PluginSharedSummary;

/** A 2xx list body, with the cloud's ETag when it sent a usable one. */
export const PluginSharedListResultSchema = z.object({
  data: z.array(PluginSharedSummarySchema),
  etag: EntityTagSchema.nullable().optional(),
});
/** The list op result: a fresh page, or a 304 for the sent `ifNoneMatch`. */
const PluginSharedListOpResultSchema = z.union([
  PluginSharedListResultSchema,
  z.strictObject({ notModified: z.literal(true) }),
]);
export type PluginSharedListResult = z.output<
  typeof PluginSharedListOpResultSchema
>;

export const PluginSharedPublishToPublicResultSchema = z.object({
  publicShare: PublicShareSchema,
});
export type PluginSharedPublishToPublicResult = z.output<
  typeof PluginSharedPublishToPublicResultSchema
>;

/** delete/revokePublic: the cloud answers 204 and the daemon reports null. */
const NoContentResultSchema = z.null();
export type PluginSharedDeleteResult = null;
export type PluginSharedRevokePublicResult = null;

// Version 2: typed results replace the version 1 `z.unknown()` results
// (check:core-protocol-versions). The version is contract metadata only; the
// manifest carries op names, so a v2 client still calls a v1 daemon and its own
// result check refuses a malformed body there (fails closed, no fallback).
const SHARED_PLUGIN_OPERATION_VERSION = 2;

function sharedQuery<Params extends z.ZodType, Result extends z.ZodType>(
  params: Params,
  result: Result,
  version = SHARED_PLUGIN_OPERATION_VERSION,
): CanopyQueryDefinition<
  'core',
  'catalog',
  readonly [typeof CORE_CATALOG_PLUGIN_SHARED_READ_GRANT.read],
  Params,
  Result
> {
  return defineCanopyQuery({
    plane: 'core',
    domain: 'catalog',
    version,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [CORE_CATALOG_PLUGIN_SHARED_READ_GRANT.read],
    params,
    result,
    error: QueryErrorSchema,
  });
}

function sharedInstruction<Params extends z.ZodType, Result extends z.ZodType>(
  params: Params,
  result: Result,
): CanopyInstructionDefinition<
  'core',
  'catalog',
  readonly [typeof CORE_CATALOG_PLUGIN_SHARED_WRITE_GRANT.write],
  Params,
  Result
> {
  return defineCanopyInstruction({
    plane: 'core',
    domain: 'catalog',
    version: SHARED_PLUGIN_OPERATION_VERSION,
    placement: 'core-only',
    idempotency: 'none',
    requiredGrants: [CORE_CATALOG_PLUGIN_SHARED_WRITE_GRANT.write],
    params,
    result,
    error: InstructionErrorSchema,
  });
}

export const CORE_CATALOG_PLUGIN_SHARED_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.plugin.shared.list': sharedQuery(
      PluginSharedListParamsSchema,
      PluginSharedListOpResultSchema,
      // Version 3: the `{ notModified: true }` result for `ifNoneMatch`. A
      // daemon before it refuses `ifNoneMatch` as an unknown param, before
      // any cloud request; main then reads that lane unconditionally.
      3,
    ),
    'core.catalog.plugin.shared.get': sharedQuery(
      PluginSharedGetParamsSchema,
      PluginSharedSummarySchema,
    ),
  });

export const CORE_CATALOG_PLUGIN_SHARED_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.plugin.shared.create': sharedInstruction(
      PluginSharedCreateParamsSchema,
      PluginSharedSummarySchema,
    ),
    'core.catalog.plugin.shared.update': sharedInstruction(
      PluginSharedUpdateParamsSchema,
      PluginSharedSummarySchema,
    ),
    'core.catalog.plugin.shared.delete': sharedInstruction(
      PluginSharedDeleteParamsSchema,
      NoContentResultSchema,
    ),
    'core.catalog.plugin.shared.publishToPublic': sharedInstruction(
      PluginSharedPublishToPublicParamsSchema,
      PluginSharedPublishToPublicResultSchema,
    ),
    'core.catalog.plugin.shared.revokePublic': sharedInstruction(
      PluginSharedRevokePublicParamsSchema,
      NoContentResultSchema,
    ),
  });
