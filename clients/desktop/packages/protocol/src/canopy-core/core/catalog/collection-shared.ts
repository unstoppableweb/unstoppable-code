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

export const CORE_CATALOG_COLLECTION_SHARED_READ_GRANT =
  'core.catalog.collection.shared.read' as const;
export const CORE_CATALOG_COLLECTION_SHARED_WRITE_GRANT =
  'core.catalog.collection.shared.write' as const;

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
  'core.catalog.collection.shared.accountMismatch',
  'core.catalog.collection.shared.linkFailed',
  'core.catalog.collection.shared.failed',
] as const;
export type CatalogCollectionSharedErrorCode =
  (typeof CATALOG_COLLECTION_SHARED_ERROR_CODES)[number];

const IdSchema = z.string().min(1).max(512);
const ShareScopeSchema = z.enum(COLLECTION_SHARE_SCOPES);
const EntityTagSchema = z
  .string()
  .max(512)
  .regex(/^[!-~](?:[ -~]*[!-~])?$/);

export const CatalogCollectionSharedListParamsSchema = z.strictObject({
  limit: z.number().int().min(1).max(1000).optional(),
  cursor: z.string().min(1).max(4096).optional(),
  query: z.string().max(512).optional(),
  createdBy: z.enum(['me', 'anyone']).optional(),
  shareScope: z.enum(['private', 'organization']).optional(),
  organizationId: IdSchema.optional(),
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

const CustomSkillSchema = z.strictObject({
  clientKey: z.string().min(1).max(512),
  name: z.string().min(1).max(512),
  rawSkill: z.string().max(MAX_SHARED_COLLECTION_BYTES),
});

const WriteShape = {
  sourceCollectionId: CatalogCollectionStoreIdSchema.optional(),
  rawCollection: z.string().min(1).max(MAX_SHARED_COLLECTION_BYTES),
  customSkills: z.array(CustomSkillSchema).max(256).optional(),
  shareScope: ShareScopeSchema.optional(),
  teamId: IdSchema.optional(),
  organizationId: IdSchema.optional(),
  capabilityPackage: CatalogCollectionPackageRefSchema.nullable().optional(),
  committedPackageUploadId: IdSchema.optional(),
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
  expectedContentHash: z.string().min(1).max(256).optional(),
});
export type CatalogCollectionSharedUpdateParams = z.output<
  typeof CatalogCollectionSharedUpdateParamsSchema
>;

export const CatalogCollectionSharedActionParamsSchema = z.strictObject({
  ...ShareIdParamsShape,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});

const OwnerSchema = z.looseObject({
  type: z.enum(['system', 'user', 'team', 'organization']),
  id: IdSchema.optional(),
});

export const CatalogCollectionSharedSummarySchema = z.looseObject({
  id: CatalogSharedCollectionIdSchema,
  contentHash: z.string().min(1).max(256),
  shareScope: ShareScopeSchema,
  owner: OwnerSchema,
  createdBy: z.looseObject({ id: IdSchema }),
  updatedAt: z.string().min(1).max(256),
});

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

export const CatalogCollectionSharedWriteResultSchema = z.strictObject({
  collection: CatalogCollectionSharedSummarySchema,
  ...linkChanged,
  detailOmitted: z.literal(true).optional(),
});
export type CatalogCollectionSharedWriteResult = z.output<
  typeof CatalogCollectionSharedWriteResultSchema
>;

export const CatalogCollectionSharedDeleteResultSchema = z.strictObject({
  clearedLinks: z.number().int().min(0),
  ...linkChanged,
});

export const CatalogCollectionSharedPublishResultSchema = z.strictObject({
  publicShare: PublicShareSchema,
});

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

export const CORE_CATALOG_COLLECTION_SHARED_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_COLLECTION_SHARED_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_COLLECTION_SHARED_INSTRUCTION_DEFINITIONS),
];
