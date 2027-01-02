import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { keyedOperationErrorSchema } from '../shared';
import {
  CatalogCollectionPublishParamsSchema,
  CatalogCollectionPublishResultSchema,
  CatalogCollectionUnpublishParamsSchema,
  CatalogCollectionUnpublishResultSchema,
} from './collection-publish';
import { CATALOG_GRANTS } from './operations';
import { CatalogEntryKindSchema } from './snapshot';

const IdSchema = z.string().min(1).max(512);

export const CATALOG_PUBLICATION_VISIBILITIES = [
  'private',
  'team',
  'organization',
  'public_link',
] as const;

export const CatalogEntryPublishPackageSchema = z.strictObject({
  analysisId: IdSchema,
  selectedOptionalResourceIds: z.array(IdSchema).max(256),
  keepInStep: z.boolean(),
});

export const CatalogEntryPublishParamsSchema = z.strictObject({
  entryId: IdSchema,
  kind: CatalogEntryKindSchema,
  expectedRevision: z.number().int().min(0),
  visibility: z.enum(CATALOG_PUBLICATION_VISIBILITIES),
  teamId: IdSchema.nullable(),
  organizationId: IdSchema.nullable(),
  package: CatalogEntryPublishPackageSchema.optional(),
  expectedAccountId: IdSchema.optional(),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: IdSchema }),
});

export const CatalogEntryPublishResultSchema = z.strictObject({
  publicationId: IdSchema,
  remoteEntryId: IdSchema,
  revision: z.string().min(1).max(256),
});

export const CORE_CATALOG_PUBLISH_CODES = [
  'core.catalog.accountMismatch',
  'core.catalog.entryNotFound',
  'core.catalog.entryNameTaken',
  'core.catalog.entryReadOnly',
  'core.catalog.packageBlocked',
  'core.catalog.packageStale',
  'core.catalog.audienceWider',
  'core.catalog.revisionConflict',
  'core.catalog.remoteUnavailable',
  'core.catalog.visibilityInvalid',
] as const;

export const CatalogEntryUnpublishParamsSchema = z.strictObject({
  publicationId: IdSchema,
  kind: CatalogEntryKindSchema,
  expectedRemoteVersion: z.string().max(256).nullable(),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: IdSchema }),
});

export const CatalogEntryUnpublishResultSchema = z.strictObject({
  publicationId: IdSchema,
});

export const CORE_CATALOG_UNPUBLISH_CODES = [
  'core.catalog.publicationNotFound',
  'core.catalog.entryReadOnly',
  'core.catalog.remoteVersionConflict',
  'core.catalog.remoteUnavailable',
] as const;

export const CatalogEntryOrCollectionPublishParamsSchema = z.union([
  CatalogEntryPublishParamsSchema,
  ...CatalogCollectionPublishParamsSchema.options,
]);
export const CatalogEntryOrCollectionPublishResultSchema = z.union([
  CatalogEntryPublishResultSchema,
  CatalogCollectionPublishResultSchema,
]);
export const CatalogEntryOrCollectionUnpublishParamsSchema = z.union([
  CatalogEntryUnpublishParamsSchema,
  CatalogCollectionUnpublishParamsSchema,
]);
export const CatalogEntryOrCollectionUnpublishResultSchema = z.union([
  CatalogEntryUnpublishResultSchema,
  CatalogCollectionUnpublishResultSchema,
]);

export const CORE_CATALOG_PUBLISH_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.entry.publish': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogEntryOrCollectionPublishParamsSchema,
      result: CatalogEntryOrCollectionPublishResultSchema,
      error: keyedOperationErrorSchema([
        ...CORE_CATALOG_PUBLISH_CODES,
        'core.catalog.remoteNotFound',
        'core.catalog.remoteAccessDenied',
        'core.catalog.remoteVersionConflict',
      ]),
    }),
    'core.catalog.entry.unpublish': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogEntryOrCollectionUnpublishParamsSchema,
      result: CatalogEntryOrCollectionUnpublishResultSchema,
      error: keyedOperationErrorSchema([
        ...CORE_CATALOG_UNPUBLISH_CODES,
        'core.catalog.remoteNotFound',
        'core.catalog.remoteAccessDenied',
      ]),
    }),
  });
