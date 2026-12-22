import { z } from 'zod';
import { MAX_SHARED_COLLECTION_BYTES } from '../../../collections';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { CanopyErrorPayloadSchema } from '../../errors';
import {
  CATALOG_COLLECTION_ERROR_CODES,
  CATALOG_COLLECTION_REQUIREMENT_KINDS,
  CatalogCollectionPackageRefSchema,
  CatalogCollectionRevisionSchema,
  CatalogSharedCollectionIdSchema,
} from './collection-entries';
import {
  CATALOG_COLLECTION_STORE_ERROR_CODES,
  CATALOG_COLLECTION_STORE_GRANT,
  CatalogCollectionStoreConfigSchema,
  CatalogCollectionStoreIdSchema,
} from './collection-store';

/*
 * Collection package install and shared-update orchestration on core-daemon
 * (CAN-9911 L5). Both operations are granted only to Electron main's proven
 * desktop peer (`core.catalog.collection.store`), bound to its lease.
 *
 * - `core.catalog.collection.package.install`: downloads and SHA-256 verifies
 *   a shared or public Collection's capability package, resolves device MCP
 *   requirements against the daemon's MCP repository, materializes standalone
 *   skills under the daemon's single skill mutation queue, saves the local
 *   Collection config, and records the install ledger row through the
 *   daemon's package-install writer (rolling back all three on failure).
 * - `core.catalog.collection.sharedUpdate.apply`: reads the live shared or
 *   public Collection snapshot, installs its capability package (if present)
 *   and resolves its skill and plugin members through the daemon's skill and
 *   plugin writers, then saves the updated Collection at `expectedRevision`.
 */

const meta = { _meta: CanopyRequestMetadataSchema.optional() };

export const CATALOG_COLLECTION_PACKAGE_INSTALL_ERROR_CODES = [
  ...CATALOG_COLLECTION_STORE_ERROR_CODES,
  CATALOG_COLLECTION_ERROR_CODES.entryNotFound,
  CATALOG_COLLECTION_ERROR_CODES.entryUnreadable,
  CATALOG_COLLECTION_ERROR_CODES.revisionConflict,
  CATALOG_COLLECTION_ERROR_CODES.remoteNotFound,
  CATALOG_COLLECTION_ERROR_CODES.remoteAccessDenied,
  CATALOG_COLLECTION_ERROR_CODES.remoteVersionConflict,
  CATALOG_COLLECTION_ERROR_CODES.remoteUnavailable,
  CATALOG_COLLECTION_ERROR_CODES.packageInvalid,
  CATALOG_COLLECTION_ERROR_CODES.installRollbackIncomplete,
  'core.catalog.collection.packageInstall.failed',
] as const;

export const CATALOG_COLLECTION_SHARED_UPDATE_ERROR_CODES = [
  ...CATALOG_COLLECTION_STORE_ERROR_CODES,
  CATALOG_COLLECTION_ERROR_CODES.entryNotFound,
  CATALOG_COLLECTION_ERROR_CODES.entryUnreadable,
  CATALOG_COLLECTION_ERROR_CODES.revisionConflict,
  CATALOG_COLLECTION_ERROR_CODES.remoteNotFound,
  CATALOG_COLLECTION_ERROR_CODES.remoteAccessDenied,
  CATALOG_COLLECTION_ERROR_CODES.remoteVersionConflict,
  CATALOG_COLLECTION_ERROR_CODES.remoteUnavailable,
  CATALOG_COLLECTION_ERROR_CODES.packageInvalid,
  CATALOG_COLLECTION_ERROR_CODES.installRollbackIncomplete,
  'core.catalog.collection.sharedUpdate.invalidPayload',
  'core.catalog.collection.sharedUpdate.notFound',
  'core.catalog.collection.sharedUpdate.conflict',
  'core.catalog.collection.sharedUpdate.permissionDenied',
  'core.catalog.collection.sharedUpdate.executionFailed',
] as const;

const CreateCollectionInputSchema = z.strictObject({
  name: z.string().min(1).max(MAX_SHARED_COLLECTION_BYTES),
  description: z.string().max(MAX_SHARED_COLLECTION_BYTES),
  sharedSource: z
    .strictObject({
      remoteId: CatalogSharedCollectionIdSchema,
      fetchedAt: z.string().max(256),
      fromPublicShare: z.boolean().optional(),
      contentHash: z.string().max(512).optional(),
    })
    .optional(),
});

export const CatalogCollectionPackageInstallParamsSchema = z.strictObject({
  ...meta,
  collectionId: CatalogSharedCollectionIdSchema,
  localCollectionId: CatalogCollectionStoreIdSchema.optional(),
  createCollection: CreateCollectionInputSchema.optional(),
  packageRef: CatalogCollectionPackageRefSchema,
  fromPublicShare: z.boolean().optional(),
});
export type CatalogCollectionPackageInstallParams = z.output<
  typeof CatalogCollectionPackageInstallParamsSchema
>;

const InstalledCollectionPackageSkillSchema = z.strictObject({
  name: z.string().min(1).max(512),
  localName: z.string().min(1).max(512),
  resourceId: z.string().min(1).max(512),
});

const CollectionPackageMcpRefSchema = z.strictObject({
  serverId: CatalogCollectionStoreIdSchema,
  configId: CatalogCollectionStoreIdSchema,
});

const CollectionPackageRequirementSchema = z.strictObject({
  id: z.string().min(1).max(512),
  kind: z.enum(CATALOG_COLLECTION_REQUIREMENT_KINDS),
  displayName: z.string().min(1).max(4096),
  required: z.boolean(),
  setupHint: z.string().max(16_384),
});

export const CatalogCollectionPackageInstallResultSchema = z.strictObject({
  collection: CatalogCollectionStoreConfigSchema,
  supportingFileCount: z.number().int().min(0),
  installedSkills: z.array(InstalledCollectionPackageSkillSchema).max(1024),
  mcpServerRefs: z.array(CollectionPackageMcpRefSchema).max(1024),
  unmetRequirements: z.array(CollectionPackageRequirementSchema).max(1024),
  uninstalledResourceLabels: z.array(z.string().max(1024)).max(1024),
  keptLocalFiles: z.array(z.string().max(4096)).max(4096),
  keptLocalFilesTruncated: z.boolean(),
});
export type CatalogCollectionPackageInstallResult = z.output<
  typeof CatalogCollectionPackageInstallResultSchema
>;

export const CatalogCollectionApplySharedUpdateParamsSchema = z.strictObject({
  ...meta,
  collectionId: CatalogCollectionStoreIdSchema,
  expectedRevision: CatalogCollectionRevisionSchema,
});
export type CatalogCollectionApplySharedUpdateParams = z.output<
  typeof CatalogCollectionApplySharedUpdateParamsSchema
>;

export const CatalogCollectionApplySharedUpdateResultSchema = z.strictObject({
  collection: CatalogCollectionStoreConfigSchema,
  preservedLegacyMcpRefs: z.boolean(),
  uninstalledResourceLabels: z.array(z.string().max(1024)).max(1024).optional(),
  keptLocalFiles: z.array(z.string().max(4096)).max(4096).optional(),
});
export type CatalogCollectionApplySharedUpdateResult = z.output<
  typeof CatalogCollectionApplySharedUpdateResultSchema
>;

export const CatalogCollectionSharedUpdateErrorDetailsSchema = z.strictObject({
  updateCode: z
    .enum([
      'invalid_payload',
      'not_found',
      'conflict',
      'permission_denied',
      'execution_failed',
    ])
    .optional(),
  partialResourceEffects: z.array(z.string().max(1024)).max(1024).optional(),
});

// Skill and Collection package requests share the same pinned receipt peer.
export const SkillPackageInstallParamsSchema = z.strictObject({
  ...meta,
  remoteId: CatalogSharedCollectionIdSchema,
  skillName: z.string().min(1).max(255),
  primaryRootName: z.string().min(1).max(255),
  packageRef: CatalogCollectionPackageRefSchema,
  publicShare: z.boolean().optional(),
});
export type SkillPackageInstallParams = z.output<
  typeof SkillPackageInstallParamsSchema
>;
export const SkillPackageInstallResultSchema = z.strictObject({
  supportingFilesComplete: z.boolean(),
  supportingFileCount: z.int().nonnegative(),
  installedDependencies: z
    .array(InstalledCollectionPackageSkillSchema.omit({ resourceId: true }))
    .max(1024),
  uninstalledResourceLabels: z.array(z.string().max(4096)).max(1024),
  keptLocalFiles: z.array(z.string().max(4096)).max(4096),
});
export type SkillPackageInstallResult = z.output<
  typeof SkillPackageInstallResultSchema
>;

export const CORE_CATALOG_COLLECTION_PACKAGE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.skill.package.install': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CATALOG_COLLECTION_STORE_GRANT],
      params: SkillPackageInstallParamsSchema,
      result: SkillPackageInstallResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z
          .enum([
            'core.catalog.skill.packageInstall.failed',
            'core.catalog.skill.packageInstall.rollbackIncomplete',
          ])
          .optional(),
        retry: z.strictObject({ kind: z.literal('never') }),
      }),
    }),
    'core.catalog.collection.package.install': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CATALOG_COLLECTION_STORE_GRANT],
      params: CatalogCollectionPackageInstallParamsSchema,
      result: CatalogCollectionPackageInstallResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum(CATALOG_COLLECTION_PACKAGE_INSTALL_ERROR_CODES).optional(),
        retry: z.strictObject({ kind: z.literal('never') }),
      }),
    }),
    'core.catalog.collection.sharedUpdate.apply': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CATALOG_COLLECTION_STORE_GRANT],
      params: CatalogCollectionApplySharedUpdateParamsSchema,
      result: CatalogCollectionApplySharedUpdateResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum(CATALOG_COLLECTION_SHARED_UPDATE_ERROR_CODES).optional(),
        details: CatalogCollectionSharedUpdateErrorDetailsSchema.optional(),
        retry: z.strictObject({ kind: z.literal('never') }),
      }),
    }),
  });

export const CORE_CATALOG_COLLECTION_PACKAGE_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_COLLECTION_PACKAGE_INSTRUCTION_DEFINITIONS),
];
