import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import {
  CatalogCollectionEntryIdSchema,
  CatalogCollectionPackageRefSchema,
  CatalogCollectionShareDocumentSchema,
  CatalogSharedCollectionHashSchema,
  CatalogSharedCollectionIdSchema,
} from './collection-entries';

const IdSchema = z.string().min(1).max(512);
const TimestampSchema = z.iso.datetime({ offset: true });
const KeyedMetaSchema = CanopyRequestMetadataSchema.extend({
  idempotencyKey: IdSchema,
});

export const CatalogCollectionShareAudienceSchema = z.discriminatedUnion(
  'visibility',
  [
    z.strictObject({
      visibility: z.literal('private'),
      teamId: z.null(),
      organizationId: z.null(),
    }),
    z.strictObject({
      visibility: z.literal('team'),
      teamId: IdSchema,
      organizationId: IdSchema.nullable(),
    }),
    z.strictObject({
      visibility: z.literal('organization'),
      teamId: z.null(),
      organizationId: IdSchema,
    }),
  ],
);

const publishFields = {
  kind: z.literal('collection'),
  expectedAccountId: IdSchema.optional(),
  _meta: KeyedMetaSchema,
};

const packageFields = {
  capabilityPackage: CatalogCollectionPackageRefSchema.nullable().optional(),
  committedPackageUploadId: IdSchema.optional(),
};

export const CatalogCollectionPublishParamsSchema = z.discriminatedUnion(
  'mode',
  [
    z.strictObject({
      ...publishFields,
      ...packageFields,
      mode: z.literal('create'),
      sourceEntryId: CatalogCollectionEntryIdSchema.nullable(),
      document: CatalogCollectionShareDocumentSchema,
      audience: CatalogCollectionShareAudienceSchema,
    }),
    z.strictObject({
      ...publishFields,
      ...packageFields,
      mode: z.literal('update'),
      publicationId: CatalogSharedCollectionIdSchema,
      sourceEntryId: CatalogCollectionEntryIdSchema.nullable(),
      expectedContentHash: CatalogSharedCollectionHashSchema.optional(),
      document: CatalogCollectionShareDocumentSchema,
      audience: CatalogCollectionShareAudienceSchema.optional(),
    }),
    z.strictObject({
      ...publishFields,
      mode: z.literal('publicLink'),
      publicationId: CatalogSharedCollectionIdSchema,
    }),
  ],
);

const NullableNameSchema = z.string().max(512).nullable();
const SlugSchema = z.string().max(512).nullable().optional();

export const CatalogCollectionShareOwnerSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('system') }),
  z.strictObject({
    type: z.literal('user'),
    id: IdSchema,
    name: NullableNameSchema,
    slug: SlugSchema,
  }),
  z.strictObject({
    type: z.literal('team'),
    id: IdSchema,
    name: NullableNameSchema,
    slug: SlugSchema,
    organization: z.strictObject({ id: IdSchema, name: NullableNameSchema }),
  }),
  z.strictObject({
    type: z.literal('organization'),
    id: IdSchema,
    name: NullableNameSchema,
    slug: SlugSchema,
  }),
]);

const SharePathSchema = z
  .string()
  .max(512)
  .regex(/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/);

export const CatalogCollectionPublicShareSchema = z.strictObject({
  externalId: CatalogSharedCollectionIdSchema,
  pinnedContentHash: CatalogSharedCollectionHashSchema,
  upToDate: z.boolean(),
  sharePath: SharePathSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const CatalogCollectionShareSchema = z.strictObject({
  id: CatalogSharedCollectionIdSchema,
  name: z.string().max(512),
  description: z.string().max(16_384),
  contentHash: CatalogSharedCollectionHashSchema,
  itemCounts: z.strictObject({
    skills: z.number().int().min(0),
    plugins: z.number().int().min(0),
    customSkills: z.number().int().min(0),
  }),
  shareScope: z.enum(['private', 'team', 'organization']),
  owner: CatalogCollectionShareOwnerSchema,
  createdBy: z.strictObject({
    id: IdSchema,
    name: NullableNameSchema,
    email: z.string().max(512).nullable(),
  }),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  canUpdate: z.boolean(),
  canDelete: z.boolean(),
  publicShare: CatalogCollectionPublicShareSchema.nullable().optional(),
});

export const CatalogCollectionPublishResultSchema = z.discriminatedUnion(
  'mode',
  [
    z.strictObject({
      kind: z.literal('collection'),
      mode: z.literal('create'),
      publicationId: CatalogSharedCollectionIdSchema,
      share: CatalogCollectionShareSchema,
    }),
    z.strictObject({
      kind: z.literal('collection'),
      mode: z.literal('update'),
      publicationId: CatalogSharedCollectionIdSchema,
      share: CatalogCollectionShareSchema,
    }),
    z.strictObject({
      kind: z.literal('collection'),
      mode: z.literal('publicLink'),
      publicationId: CatalogSharedCollectionIdSchema,
      publicShare: CatalogCollectionPublicShareSchema,
    }),
  ],
);

export const CATALOG_COLLECTION_UNPUBLISH_SCOPES = [
  'publicLink',
  'share',
] as const;

export const CatalogCollectionUnpublishParamsSchema = z.strictObject({
  publicationId: CatalogSharedCollectionIdSchema,
  kind: z.literal('collection'),
  scope: z.enum(CATALOG_COLLECTION_UNPUBLISH_SCOPES),
  expectedRemoteVersion: z.string().max(256).nullable(),
  _meta: KeyedMetaSchema,
});

export const CatalogCollectionUnpublishResultSchema = z.strictObject({
  kind: z.literal('collection'),
  scope: z.enum(CATALOG_COLLECTION_UNPUBLISH_SCOPES),
  publicationId: CatalogSharedCollectionIdSchema,
});
