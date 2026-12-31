import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CanopyErrorPayloadSchema } from '../../errors';
import { inherentOperationErrorSchema } from '../shared';
import {
  COLLECTION_SHARE_SCOPES,
  MAX_SHARED_COLLECTION_BYTES,
} from '../../../collections';
import { SelectionRefOwnerSchema } from '../../../plugins/selection-ref-owner';
import {
  CATALOG_COLLECTION_ERROR_CODES,
  CatalogCollectionRevisionSchema,
} from './collection-entries';

export const CATALOG_COLLECTION_STORE_GRANT =
  'core.catalog.collection.store' as const;

export const CatalogCollectionStoreIdSchema = z
  .string()
  .regex(/^[a-f0-9-]{1,128}$/);

const TextSchema = z.string().max(MAX_SHARED_COLLECTION_BYTES);
const RefFieldSchema = z.string().max(16_384);
const TimestampSchema = z.string().max(256);
const MAX_MEMBERS = 65_536;

export const CatalogCollectionStoreRemoteSchema = z.strictObject({
  accountId: z.string().min(1).max(512).optional(),
  remoteId: z.string().min(1).max(512),
  contentHash: z.string().min(1).max(512),
  shareScope: z.enum(COLLECTION_SHARE_SCOPES),
  sharedAt: z.string().min(1).max(64),
  publicLink: z.string().max(4096).optional(),
  ownerName: z.string().max(1024).optional(),
});

const SharedSourceSchema = z.looseObject({
  remoteId: z.string().max(512),
  fetchedAt: TimestampSchema,
  fromPublicShare: z.boolean().optional(),
  contentHash: z.string().max(512).optional(),
});

export const CatalogCollectionStoreConfigSchema = z.looseObject({
  revision: CatalogCollectionRevisionSchema.optional(),
  id: CatalogCollectionStoreIdSchema,
  name: TextSchema,
  description: TextSchema,
  skills: z
    .array(z.object({ sourceId: RefFieldSchema, skillName: RefFieldSchema }))
    .max(MAX_MEMBERS),
  plugins: z
    .array(
      z.object({
        marketplaceId: RefFieldSchema,
        pluginName: RefFieldSchema,
      }),
    )
    .max(MAX_MEMBERS),
  mcpServers: z
    .array(
      z.object({
        serverId: RefFieldSchema,
        configId: RefFieldSchema,
        owner: SelectionRefOwnerSchema.optional(),
      }),
    )
    .max(MAX_MEMBERS),
  createdAt: TimestampSchema.optional(),
  updatedAt: TimestampSchema,
  remote: CatalogCollectionStoreRemoteSchema.optional(),
  sharedSource: SharedSourceSchema.optional(),
});
export type CatalogCollectionStoreConfig = z.output<
  typeof CatalogCollectionStoreConfigSchema
>;

export const CatalogCollectionStoreIndexEntrySchema = z.looseObject({
  id: CatalogCollectionStoreIdSchema,
  name: TextSchema,
  description: TextSchema,
  createdAt: TimestampSchema.optional(),
  updatedAt: TimestampSchema,
  revision: CatalogCollectionRevisionSchema.optional(),
  skillCount: z.number().int().nonnegative(),
  pluginCount: z.number().int().nonnegative(),
  mcpServerCount: z.number().int().nonnegative(),
  hasExistingShare: z.boolean().optional(),
  remote: CatalogCollectionStoreRemoteSchema.optional(),
  sharedSource: z
    .strictObject({
      remoteId: z.string().max(512),
      contentHash: z.string().max(512).optional(),
      fromPublicShare: z.boolean().optional(),
    })
    .optional(),
  hasSharedSource: z.boolean().optional(),
  provenanceUnknown: z.boolean().optional(),
});

export type CatalogCollectionStoreIndexEntry = z.output<
  typeof CatalogCollectionStoreIndexEntrySchema
>;

export const CatalogCollectionStoreIndexSchema = z.strictObject({
  version: z.literal(2),
  entrySchema: z.literal(2).optional(),
  memberCountsSchema: z.literal(1).optional(),
  authorLinkSchema: z.literal(1).optional(),
  collections: z
    .array(CatalogCollectionStoreIndexEntrySchema)
    .max(MAX_MEMBERS * 4),
});

export const CatalogCollectionStoreBytesStateSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({ status: z.literal('missing') }),
    z.strictObject({ status: z.literal('readable') }),
    z.strictObject({
      status: z.literal('corrupt'),
      storedBytesHash: z.string().regex(/^[a-f0-9]{64}$/),
    }),
    z.strictObject({ status: z.literal('unreadable') }),
  ],
);
export type CatalogCollectionStoreBytesState = z.output<
  typeof CatalogCollectionStoreBytesStateSchema
>;

export const CatalogCollectionStoreCorruptDeleteOutcomeSchema = z.enum([
  'deleted',
  'missing',
  'readable',
  'unreadable',
  'changed',
]);
export type CatalogCollectionStoreCorruptDeleteOutcome = z.output<
  typeof CatalogCollectionStoreCorruptDeleteOutcomeSchema
>;

const changed = { inventoryChanged: z.boolean() };
const queryMeta = { _meta: CanopyQueryRequestMetadataSchema.optional() };
const meta = { _meta: CanopyRequestMetadataSchema.optional() };

export const CatalogCollectionStoreIndexGetParamsSchema = z.strictObject({
  ...queryMeta,
  view: z.enum(['listed', 'all']),
});

export const CatalogCollectionStoreIndexGetResultSchema = z.strictObject({
  index: CatalogCollectionStoreIndexSchema,
  ...changed,
});

export const CatalogCollectionStoreGetParamsSchema = z.strictObject({
  ...queryMeta,
  id: CatalogCollectionStoreIdSchema,
  read: z.enum(['config', 'configNoRecovery', 'bytesState']),
});

export const CatalogCollectionStoreGetResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('found'),
      collection: CatalogCollectionStoreConfigSchema,
      ...changed,
    }),
    z.strictObject({
      status: z.literal('missing'),
      ...changed,
    }),
    z.strictObject({
      status: z.literal('failed'),
      errorName: z.enum(['SyntaxError', 'TypeError', 'Error']),
      errno: z.string().max(64).nullable(),
      message: z.string().max(4096),
      ...changed,
    }),
    z.strictObject({
      status: z.literal('bytesState'),
      state: CatalogCollectionStoreBytesStateSchema,
    }),
  ],
);

const ExpectationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('absent') }),
  z.strictObject({
    kind: z.literal('revision'),
    revision: CatalogCollectionRevisionSchema,
  }),
]);

export const CatalogCollectionStoreSaveParamsSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('write'),
      ...meta,
      collection: CatalogCollectionStoreConfigSchema,
      expected: ExpectationSchema,
    }),
    z.strictObject({
      kind: z.literal('remoteSet'),
      ...meta,
      id: CatalogCollectionStoreIdSchema,
      remote: CatalogCollectionStoreRemoteSchema,
    }),
    z.strictObject({
      kind: z.literal('remoteClear'),
      ...meta,
      remoteId: z.string().min(1).max(512),
    }),
  ],
);

export const CatalogCollectionStoreSaveResultSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('write'),
      collection: CatalogCollectionStoreConfigSchema,
      ...changed,
    }),
    z.strictObject({
      kind: z.literal('remoteSet'),
      found: z.boolean(),
      ...changed,
    }),
    z.strictObject({
      kind: z.literal('remoteClear'),
      count: z.number().int().nonnegative(),
      ...changed,
    }),
  ],
);

export const CatalogCollectionStoreDeleteParamsSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('delete'),
      ...meta,
      id: CatalogCollectionStoreIdSchema,
      expected: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('any') }),
        z.strictObject({
          kind: z.literal('revision'),
          revision: CatalogCollectionRevisionSchema,
        }),
      ]),
    }),
    z.strictObject({
      kind: z.literal('corrupt'),
      ...meta,
      id: CatalogCollectionStoreIdSchema,
      storedBytesHash: z.string().regex(/^[a-f0-9]{64}$/),
    }),
    z.strictObject({
      kind: z.literal('rollback'),
      ...meta,
      id: CatalogCollectionStoreIdSchema,
      acceptedRevisions: z.array(CatalogCollectionRevisionSchema).min(1).max(2),
    }),
  ],
);

export const CatalogCollectionStoreDeleteResultSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('delete'),
      sharedSource: SharedSourceSchema.nullable(),
      ...changed,
    }),
    z.strictObject({
      kind: z.literal('corrupt'),
      outcome: CatalogCollectionStoreCorruptDeleteOutcomeSchema,
      sharedSource: SharedSourceSchema.nullable(),
      ...changed,
    }),
    z.strictObject({
      kind: z.literal('rollback'),
      removed: z.boolean(),
      ...changed,
    }),
  ],
);

export const CATALOG_COLLECTION_STORE_ERROR_CODES = [
  'core.catalog.collectionStore.conflict',
  'core.catalog.collectionStore.notFound',
  'core.catalog.collectionStore.invalid',
  'core.catalog.collectionStore.indexRebuilding',
  'core.catalog.collectionStore.rollbackChanged',
] as const;
export type CatalogCollectionStoreErrorCode =
  (typeof CATALOG_COLLECTION_STORE_ERROR_CODES)[number];

const storeInstructionError = CanopyErrorPayloadSchema.extend({
  code: z.enum(CATALOG_COLLECTION_STORE_ERROR_CODES).optional(),
  retry: z.strictObject({ kind: z.literal('never') }),
});

export const CORE_CATALOG_COLLECTION_STORE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.collection.index.get': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_COLLECTION_STORE_GRANT],
      params: CatalogCollectionStoreIndexGetParamsSchema,
      result: CatalogCollectionStoreIndexGetResultSchema,
      error: inherentOperationErrorSchema([
        'core.catalog.collectionStore.indexRebuilding',
        'core.catalog.collectionStore.invalid',
      ]),
    }),
    'core.catalog.collection.get': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_COLLECTION_STORE_GRANT],
      params: CatalogCollectionStoreGetParamsSchema,
      result: CatalogCollectionStoreGetResultSchema,
      error: inherentOperationErrorSchema([
        'core.catalog.collectionStore.invalid',
      ]),
    }),
  });

export const CORE_CATALOG_COLLECTION_STORE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.collection.save': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CATALOG_COLLECTION_STORE_GRANT],
      params: CatalogCollectionStoreSaveParamsSchema,
      result: CatalogCollectionStoreSaveResultSchema,
      error: storeInstructionError,
    }),
    'core.catalog.collection.delete': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CATALOG_COLLECTION_STORE_GRANT],
      params: CatalogCollectionStoreDeleteParamsSchema,
      result: CatalogCollectionStoreDeleteResultSchema,
      error: storeInstructionError,
    }),
  });

export const CatalogCollectionDuplicateParamsSchema = z.strictObject({
  ...meta,
  id: CatalogCollectionStoreIdSchema,
});

export const CatalogCollectionDuplicateResultSchema = z.strictObject({
  collection: CatalogCollectionStoreConfigSchema,
  ...changed,
});

export const CORE_CATALOG_COLLECTION_DUPLICATE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.collection.duplicate': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CATALOG_COLLECTION_STORE_GRANT],
      params: CatalogCollectionDuplicateParamsSchema,
      result: CatalogCollectionDuplicateResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z
          .enum([
            ...CATALOG_COLLECTION_STORE_ERROR_CODES,
            CATALOG_COLLECTION_ERROR_CODES.entryUnreadable,
          ])
          .optional(),
        retry: z.strictObject({ kind: z.literal('never') }),
      }),
    }),
  });

export const CORE_CATALOG_COLLECTION_STORE_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_COLLECTION_STORE_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_COLLECTION_STORE_INSTRUCTION_DEFINITIONS),
];
