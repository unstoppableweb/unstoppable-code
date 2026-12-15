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
import {
  COLLECTION_SHARE_SCOPES,
  MAX_SHARED_COLLECTION_BYTES,
} from '../../../collections';
import {
  CatalogCollectionPackageRefSchema,
  CatalogSharedCollectionIdSchema,
} from './collection-entries';
import { CatalogCollectionStoreIdSchema } from './collection-store';

// ---------------------------------------------------------------------------
// Hosted Collection sharing on the core (CAN-9911 T04).
//
// The core makes the hosted share calls with its own cloud account
// credential, and writes the author-side share link of the local source
// Collection through its one Collection store queue (T02) in the same call:
// a create or update links the source once the share landed (a create whose
// link fails deletes the share again), and a delete clears every link to the
// deleted share. Electron main keeps every authorization decision before it
// sends: the selected resource context, the share audience and transition,
// the installed-resource and MCP-member refusals, and the secret scan of the
// exact skill text sent. No credential or host path crosses this boundary.
// ---------------------------------------------------------------------------

/**
 * Hosted share reads run under the core's cloud credential, so they take
 * their own grant rather than the catalog read every same-user peer holds.
 * The core gives it, like the write grant, only to the launching desktop's
 * proven peer.
 */
export const CORE_CATALOG_COLLECTION_SHARED_READ_GRANT =
  'core.catalog.collection.shared.read' as const;
export const CORE_CATALOG_COLLECTION_SHARED_WRITE_GRANT =
  'core.catalog.collection.shared.write' as const;

/**
 * Minor schema revision 2 of the share writes (CAN-10044 rule C2, protocol
 * rule 5): they accept `pluginPins`. An earlier daemon rejects the param, so
 * main runs a pinned write in process there.
 */
export const CORE_CATALOG_COLLECTION_SHARED_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.catalog.collection.shared.create': 2,
  'core.catalog.collection.shared.update': 2,
};

export const CATALOG_COLLECTION_SHARED_ERROR_CODES = [
  'core.catalog.collection.shared.notFound',
  'core.catalog.collection.shared.conflict',
  'core.catalog.collection.shared.cloudUnavailable',
  'core.catalog.collection.shared.capabilityUnavailable',
  'core.catalog.collection.shared.invalidRequest',
  'core.catalog.collection.shared.hostUnattached',
  /** The core's cloud account is not `_meta.expectedCloudAccountId`; nothing was sent. */
  'core.catalog.collection.shared.accountMismatch',
  /**
   * The share landed but its local link could not be stored. On create the
   * share was deleted again (`details.shareRemoved`); on update it stays.
   */
  'core.catalog.collection.shared.linkFailed',
  'core.catalog.collection.shared.failed',
] as const;
export type CatalogCollectionSharedErrorCode =
  (typeof CATALOG_COLLECTION_SHARED_ERROR_CODES)[number];

const IdSchema = z.string().min(1).max(512);
const ShareScopeSchema = z.enum(COLLECTION_SHARE_SCOPES);
// An HTTP entity tag as an If-None-Match / ETag header value.
const EntityTagSchema = z
  .string()
  .max(512)
  .regex(/^[!-~](?:[ -~]*[!-~])?$/);

export const CatalogCollectionSharedListParamsSchema = z.strictObject({
  limit: z.number().int().min(1).max(1000).optional(),
  cursor: z.string().min(1).max(4096).optional(),
  query: z.string().max(512).optional(),
  createdBy: z.enum(['me', 'anyone']).optional(),
  /** One resource lane: the personal lane is `private`. */
  shareScope: z.enum(['private', 'organization']).optional(),
  organizationId: IdSchema.optional(),
  /** The lane's cached ETag, sent as If-None-Match. */
  ifNoneMatch: EntityTagSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CatalogCollectionSharedListParams = z.output<
  typeof CatalogCollectionSharedListParamsSchema
>;

const ShareIdParamsShape = {
  collectionId: CatalogSharedCollectionIdSchema,
};

export const CatalogCollectionSharedGetParamsSchema = z.strictObject({
  ...ShareIdParamsShape,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CatalogCollectionSharedGetParams = z.output<
  typeof CatalogCollectionSharedGetParamsSchema
>;

const CustomSkillSchema = z.strictObject({
  clientKey: z.string().min(1).max(512),
  name: z.string().min(1).max(512),
  rawSkill: z.string().max(MAX_SHARED_COLLECTION_BYTES),
});

const WriteShape = {
  /** The local Collection whose author-side link the core stores. */
  sourceCollectionId: CatalogCollectionStoreIdSchema.optional(),
  rawCollection: z.string().min(1).max(MAX_SHARED_COLLECTION_BYTES),
  customSkills: z.array(CustomSkillSchema).max(256).optional(),
  shareScope: ShareScopeSchema.optional(),
  teamId: IdSchema.optional(),
  organizationId: IdSchema.optional(),
  capabilityPackage: CatalogCollectionPackageRefSchema.nullable().optional(),
  committedPackageUploadId: IdSchema.optional(),
  /**
   * The commits main's catalog reviewed for the GitHub plugin members
   * (CAN-10044 rule C2), forwarded verbatim; the cloud validates them. From
   * schema revision 2: main sends it only to a daemon that advertises that.
   */
  pluginPins: z.array(z.unknown()).max(256).optional(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
};

export const CatalogCollectionSharedCreateParamsSchema =
  z.strictObject(WriteShape);
export type CatalogCollectionSharedCreateParams = z.output<
  typeof CatalogCollectionSharedCreateParamsSchema
>;

export const CatalogCollectionSharedUpdateParamsSchema = z.strictObject({
  ...ShareIdParamsShape,
  ...WriteShape,
  /** Refuses with `conflict` when the share's content moved since this hash. */
  expectedContentHash: z.string().min(1).max(256).optional(),
});
export type CatalogCollectionSharedUpdateParams = z.output<
  typeof CatalogCollectionSharedUpdateParamsSchema
>;

export const CatalogCollectionSharedActionParamsSchema = z.strictObject({
  ...ShareIdParamsShape,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CatalogCollectionSharedActionParams = z.output<
  typeof CatalogCollectionSharedActionParamsSchema
>;

// ---- Results ---------------------------------------------------------------
//
// The cloud owns the share document's shape; the core checks the fields it
// and the desktop act on (identity, owner, author, content hash, scope) and
// passes the rest through unchanged.

const OwnerSchema = z.looseObject({
  type: z.enum(['system', 'user', 'team', 'organization']),
  id: IdSchema.optional(),
});

/** One hosted share as the cloud answers it (`SharedCollectionSummary`). */
export const CatalogCollectionSharedSummarySchema = z.looseObject({
  id: CatalogSharedCollectionIdSchema,
  contentHash: z.string().min(1).max(256),
  shareScope: ShareScopeSchema,
  owner: OwnerSchema,
  createdBy: z.looseObject({ id: IdSchema }),
  updatedAt: z.string().min(1).max(256),
});

/**
 * get: one share's detail as the cloud answers it. A detail too large for the
 * core to hold whole keeps its canonical `collection` document and
 * `rawCollection` bytes and leaves out the custom skill texts, marked
 * `customSkillsOmitted`: enough to open and edit the share, never taken as
 * the skill texts an import installs.
 */
export const CatalogCollectionSharedDetailSchema =
  CatalogCollectionSharedSummarySchema.extend({
    customSkillsOmitted: z.literal(true).optional(),
  });

const PublicShareSchema = z.looseObject({
  externalId: IdSchema,
  sharePath: z.string().min(1).max(2048),
});

export const CatalogCollectionSharedListResultSchema = z.union([
  z.strictObject({
    collections: z.array(CatalogCollectionSharedSummarySchema),
    nextCursor: z.string().min(1).max(4096).nullable(),
    etag: EntityTagSchema.nullable(),
  }),
  z.strictObject({ notModified: z.literal(true) }),
]);
export type CatalogCollectionSharedListResult = z.output<
  typeof CatalogCollectionSharedListResultSchema
>;

const linkChanged = { inventoryChanged: z.boolean() };

/** create/update: the share as the cloud stored it, and whether a link changed. */
export const CatalogCollectionSharedWriteResultSchema = z.strictObject({
  collection: CatalogCollectionSharedSummarySchema,
  ...linkChanged,
  /**
   * A receipt, not a detail: the write landed (and its link changed as
   * `inventoryChanged` says), but its reply was too large to keep the
   * canonical `collection` document, so `collection` carries only the share's
   * identity. The caller re-reads the share rather than hydrating from it.
   */
  detailOmitted: z.literal(true).optional(),
});
export type CatalogCollectionSharedWriteResult = z.output<
  typeof CatalogCollectionSharedWriteResultSchema
>;

export const CatalogCollectionSharedDeleteResultSchema = z.strictObject({
  /** How many local Collections' links to the deleted share were cleared. */
  clearedLinks: z.number().int().min(0),
  ...linkChanged,
});
export type CatalogCollectionSharedDeleteResult = z.output<
  typeof CatalogCollectionSharedDeleteResultSchema
>;

export const CatalogCollectionSharedPublishResultSchema = z.strictObject({
  publicShare: PublicShareSchema,
});
export type CatalogCollectionSharedPublishResult = z.output<
  typeof CatalogCollectionSharedPublishResultSchema
>;

const NonIdempotentRetryDirectiveSchema = z.discriminatedUnion('kind', [
  CanopyRetryDirectiveSchema.options[0],
  CanopyRetryDirectiveSchema.options[3],
]);
const instructionError: z.ZodType<CanopyErrorPayload> =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CATALOG_COLLECTION_SHARED_ERROR_CODES).optional(),
    retry: NonIdempotentRetryDirectiveSchema,
  });

const query = <P extends z.ZodType, R extends z.ZodType>(
  params: P,
  result: R,
): CanopyQueryDefinition<
  'core',
  'catalog',
  readonly [typeof CORE_CATALOG_COLLECTION_SHARED_READ_GRANT],
  P,
  R
> =>
  defineCanopyQuery({
    plane: 'core',
    domain: 'catalog',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [CORE_CATALOG_COLLECTION_SHARED_READ_GRANT],
    params,
    result,
    error: inherentOperationErrorSchema(CATALOG_COLLECTION_SHARED_ERROR_CODES),
  });

// A lost reply is never replayed: the hosted write may have landed.
const instruction = <P extends z.ZodType, R extends z.ZodType>(
  params: P,
  result: R,
): CanopyInstructionDefinition<
  'core',
  'catalog',
  readonly [typeof CORE_CATALOG_COLLECTION_SHARED_WRITE_GRANT],
  P,
  R
> =>
  defineCanopyInstruction({
    plane: 'core',
    domain: 'catalog',
    version: 1,
    placement: 'core-only',
    idempotency: 'none',
    requiredGrants: [CORE_CATALOG_COLLECTION_SHARED_WRITE_GRANT],
    params,
    result,
    error: instructionError,
  });

export const CORE_CATALOG_COLLECTION_SHARED_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.collection.shared.list': query(
      CatalogCollectionSharedListParamsSchema,
      CatalogCollectionSharedListResultSchema,
    ),
    'core.catalog.collection.shared.get': query(
      CatalogCollectionSharedGetParamsSchema,
      CatalogCollectionSharedDetailSchema,
    ),
  });

export const CORE_CATALOG_COLLECTION_SHARED_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.collection.shared.create': instruction(
      CatalogCollectionSharedCreateParamsSchema,
      CatalogCollectionSharedWriteResultSchema,
    ),
    'core.catalog.collection.shared.update': instruction(
      CatalogCollectionSharedUpdateParamsSchema,
      CatalogCollectionSharedWriteResultSchema,
    ),
    'core.catalog.collection.shared.delete': instruction(
      CatalogCollectionSharedActionParamsSchema,
      CatalogCollectionSharedDeleteResultSchema,
    ),
    'core.catalog.collection.shared.publishToPublic': instruction(
      CatalogCollectionSharedActionParamsSchema,
      CatalogCollectionSharedPublishResultSchema,
    ),
    'core.catalog.collection.shared.revokePublic': instruction(
      CatalogCollectionSharedActionParamsSchema,
      z.null(),
    ),
  });

/** Every operation this slice adds, for routing and lease binding. */
export const CORE_CATALOG_COLLECTION_SHARED_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_COLLECTION_SHARED_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_COLLECTION_SHARED_INSTRUCTION_DEFINITIONS),
];
