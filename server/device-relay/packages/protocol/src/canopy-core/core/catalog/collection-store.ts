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

// ---------------------------------------------------------------------------
// The local Collection store on the core (CAN-9911 T02).
//
// The core owns `<data>/collections`: the index, every collection config, the
// damaged or newer index copies set aside beside it, and the one-time
// conversion of legacy `<data>/bundles`. It is the store's one writer, and
// every read, repair, guarded save, delete, author link change and rollback
// runs on its one queue.
//
// The caller (Electron main) keeps every authorization decision: the
// selected resource context, hosted share reads with its cloud credential,
// install receipts and shared item subscriptions. It reads the revision it
// decided on and sends it with the write; the core checks it under its queue,
// so a decision made on an older snapshot never lands on a newer one. No
// credential, host path or other secret crosses this boundary (the only URL
// is a share link's public display link): a caller names a store id, never
// a file.
// ---------------------------------------------------------------------------

/** Only Electron main's own session holds this; windows and other peers never do. */
export const CATALOG_COLLECTION_STORE_GRANT =
  'core.catalog.collection.store' as const;

/** A store id as `collections/collection-<id>.json` spells it. */
export const CatalogCollectionStoreIdSchema = z
  .string()
  .regex(/^[a-f0-9-]{1,128}$/);

// Bounds for stored records, not editor limits: far above what the editor
// writes (a whole shared Collection document is at most 1 MiB), so stored
// Collections keep reading and saving, while each list stays capped.
const TextSchema = z.string().max(MAX_SHARED_COLLECTION_BYTES);
const RefFieldSchema = z.string().max(16_384);
const TimestampSchema = z.string().max(256);
const MAX_MEMBERS = 65_536;

/** The author-side link to a collection's own share, as `parseShareRemoteMetadata` reads it. */
export const CatalogCollectionStoreRemoteSchema = z.strictObject({
  accountId: z.string().min(1).max(512).optional(),
  remoteId: z.string().min(1).max(512),
  contentHash: z.string().min(1).max(512),
  shareScope: z.enum(COLLECTION_SHARE_SCOPES),
  sharedAt: z.string().min(1).max(64),
  publicLink: z.string().max(4096).optional(),
  ownerName: z.string().max(1024).optional(),
});

/** Where an added Collection came from, as its config stores it. */
const SharedSourceSchema = z.looseObject({
  remoteId: z.string().max(512),
  fetchedAt: TimestampSchema,
  fromPublicShare: z.boolean().optional(),
  contentHash: z.string().max(512).optional(),
});

/**
 * A stored config, as the file holds it. Loose: top-level properties an older
 * or newer app wrote round-trip unchanged. A member is its identity fields
 * (and, for an MCP server, its organization owner); any other field stored
 * on a member is not kept.
 */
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
        /** An organization's connection; absent is the person's own. */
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

/** One listing row of `collections/index.json`. */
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

/** Whether a stored config can be read, and the SHA-256 of its bytes when it can't. */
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

/** Every reply says whether the index was written, so the caller can tell its subscribers. */
const changed = { inventoryChanged: z.boolean() };
const queryMeta = { _meta: CanopyQueryRequestMetadataSchema.optional() };
const meta = { _meta: CanopyRequestMetadataSchema.optional() };

export const CatalogCollectionStoreIndexGetParamsSchema = z.strictObject({
  ...queryMeta,
  /** `listed` refuses while a rebuild is incomplete; `all` is for provenance reads. */
  view: z.enum(['listed', 'all']),
});

export const CatalogCollectionStoreIndexGetResultSchema = z.strictObject({
  index: CatalogCollectionStoreIndexSchema,
  ...changed,
});
export type CatalogCollectionStoreIndexGetResult = z.output<
  typeof CatalogCollectionStoreIndexGetResultSchema
>;

export const CatalogCollectionStoreGetParamsSchema = z.strictObject({
  ...queryMeta,
  id: CatalogCollectionStoreIdSchema,
  /**
   * `config` recovers a missing config from the index or legacy bundles
   * first; `configNoRecovery` reads the file alone; `bytesState` reports
   * whether the bytes are readable and, when they aren't, their hash.
   */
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
    /**
     * Bytes that do not parse or validate (no `errno`), or that the core could
     * not read (their `errno` only, never a host path).
     */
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
export type CatalogCollectionStoreGetResult = z.output<
  typeof CatalogCollectionStoreGetResultSchema
>;

const ExpectationSchema = z.discriminatedUnion('kind', [
  /** A new collection: refused when the id is already stored. */
  z.strictObject({ kind: z.literal('absent') }),
  /** A replacement: refused unless the stored revision is still this one. */
  z.strictObject({
    kind: z.literal('revision'),
    revision: CatalogCollectionRevisionSchema,
  }),
]);

export const CatalogCollectionStoreSaveParamsSchema = z.discriminatedUnion(
  'kind',
  [
    /**
     * Writes one prepared config and its index row. The core keeps a stored
     * creation date (a caller's never wins) and restores both files when a
     * write fails after it started.
     */
    z.strictObject({
      kind: z.literal('write'),
      ...meta,
      collection: CatalogCollectionStoreConfigSchema,
      expected: ExpectationSchema,
    }),
    /** Sets the author-side link of one collection; sharing writes it. */
    z.strictObject({
      kind: z.literal('remoteSet'),
      ...meta,
      id: CatalogCollectionStoreIdSchema,
      remote: CatalogCollectionStoreRemoteSchema,
    }),
    /** Clears every author-side link to one deleted share. */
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
export type CatalogCollectionStoreSaveResult = z.output<
  typeof CatalogCollectionStoreSaveResultSchema
>;

export const CatalogCollectionStoreDeleteParamsSchema = z.discriminatedUnion(
  'kind',
  [
    /** Deletes one collection; with a revision, only while it is still that one. */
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
    /** Deletes a config that cannot be read, only while its bytes still hash to this. */
    z.strictObject({
      kind: z.literal('corrupt'),
      ...meta,
      id: CatalogCollectionStoreIdSchema,
      storedBytesHash: z.string().regex(/^[a-f0-9]{64}$/),
    }),
    /** Removes an aborted install's own write, only while it is still that write. */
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
      /** The install source read before the file went, for the caller's subscriptions. */
      sharedSource: SharedSourceSchema.nullable(),
      ...changed,
    }),
    z.strictObject({
      kind: z.literal('corrupt'),
      outcome: CatalogCollectionStoreCorruptDeleteOutcomeSchema,
      /** The install source the deleted bytes still named, for the caller's subscriptions. */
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
export type CatalogCollectionStoreDeleteResult = z.output<
  typeof CatalogCollectionStoreDeleteResultSchema
>;

/** Operation codes the collection store refuses with. */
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
    // Each write runs under the core's one store queue; a lost reply is never
    // replayed, the caller reads the collection again.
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

/** CAN-9911 L5: the whole duplicate, in its own registry (store contract unchanged). */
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
      // Also the resource context refusal the entry operations answer.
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

/** Every operation this slice adds, for routing and lease binding. */
export const CORE_CATALOG_COLLECTION_STORE_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_COLLECTION_STORE_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_COLLECTION_STORE_INSTRUCTION_DEFINITIONS),
];
