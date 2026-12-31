import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { keyedOperationErrorSchema } from '../shared';
import { CATALOG_SKILL_SOURCE_MAX_SKILLS } from './skills';

const IdSchema = z.string().min(1).max(512);
const Keyed = CanopyRequestMetadataSchema.extend({ idempotencyKey: IdSchema });
const ContentHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const PackageDigestSchema = z.string().regex(/^pp:v1:[A-Za-z0-9_-]{43}$/);
const TimestampSchema = z.string().min(1).max(64);
export const CATALOG_SKILL_CONSENT_MAX_ITEMS = 10_000;
export const CATALOG_SKILL_PACKAGE_MAX_RESOURCES = 500;
export const CATALOG_SKILL_PACKAGE_MAX_ENTRIES = 2_000;
export const CATALOG_SKILL_PACKAGE_MAX_REUSABLE_IDS = 2_000;
export const CATALOG_SKILL_PACKAGE_MAX_KEPT_FILES = 10_000;

const PublicShareOriginSchema = z.strictObject({
  externalId: IdSchema,
  contentHash: ContentHashSchema,
  collection: z
    .strictObject({ externalId: IdSchema, contentHash: ContentHashSchema })
    .nullable(),
});

export const CatalogSkillRawWriteParamsSchema = z.strictObject({
  skillName: z.string().min(1).max(255),
  rawSkill: z.string().max(2_000_000),
  sourceRemoteId: IdSchema.nullable(),
  publicShare: PublicShareOriginSchema.nullable(),
  inCollection: z.boolean(),
  directLocal: z.boolean().optional(),
  replaceInstalled: z
    .strictObject({
      skillName: z.string().min(1).max(255),
      expectedLocalContentHash: ContentHashSchema,
      expectedSourceContentHash: ContentHashSchema,
      expectedSourcePackageDigest: z
        .string()
        .regex(/^pp:v1:[A-Za-z0-9_-]{43}$/)
        .nullable(),
    })
    .nullable(),
  _meta: Keyed,
});
export const CatalogSkillRawWriteResultSchema = z.strictObject({
  skillId: IdSchema,
  skillName: z.string().min(1).max(255),
  subscriptionWarning: z.literal('subscription-update-failed').nullable(),
});

export const CatalogSkillShareLinkSchema = z.strictObject({
  accountId: IdSchema.nullable(),
  remoteId: IdSchema,
  contentHash: ContentHashSchema,
  shareScope: z.enum(['private', 'team', 'organization']),
  sharedAt: z.iso.datetime(),
  publicLink: z.string().max(4096).nullable(),
  ownerName: z.string().max(512).nullable(),
});

export const CatalogSkillRemoteMetadataWriteParamsSchema = z.strictObject({
  localId: IdSchema,
  remote: CatalogSkillShareLinkSchema,
  linkSince: z.number().int().min(0),
  replaceOnly: z.boolean(),
  _meta: Keyed,
});
export const CatalogSkillByRemoteIdParamsSchema = z.strictObject({
  remoteId: IdSchema,
  _meta: Keyed,
});
export const CatalogSkillRemoteMetadataClearResultSchema = z.strictObject({
  cleared: z.number().int().min(0).max(100_000),
});

const ConsentListSchema = z
  .array(z.string().max(4096))
  .max(CATALOG_SKILL_CONSENT_MAX_ITEMS);

export const CatalogSkillCloudConsentSchema = z.strictObject({
  accountId: IdSchema,
  remoteId: IdSchema,
  keepInStep: z.boolean(),
  consentedAt: TimestampSchema,
  selectedOptionalResourceIds: ConsentListSchema,
  files: ConsentListSchema,
  withheld: ConsentListSchema,
  audience: z
    .enum(['private', 'public_link', 'team', 'organization'])
    .nullable(),
  sourceFingerprint: z.string().max(512).nullable(),
});

export const CatalogSkillCloudConsentSetParamsSchema = z.strictObject({
  localId: IdSchema,
  consent: CatalogSkillCloudConsentSchema,
  _meta: Keyed,
});

const OrgCopyTargetShape = {
  organizationId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  skillName: z
    .string()
    .max(128)
    .regex(/^(?!(?:constructor|prototype)$)[a-z0-9]+(?:-[a-z0-9]+)*$/),
};

export const CatalogSkillOrgCopyWriteParamsSchema = z.strictObject({
  ...OrgCopyTargetShape,
  rawSkill: z.string().max(2_000_000),
  _meta: Keyed,
});
export const CatalogSkillOrgCopyRemoveParamsSchema = z.strictObject({
  ...OrgCopyTargetShape,
  _meta: Keyed,
});

export const CatalogSkillInstallOutcomeSchema = z.strictObject({
  name: z.string().min(1).max(512),
  outcome: z.enum(['installed', 'kept', 'occupied', 'not_found', 'ambiguous']),
});
export const CatalogSkillInstallReportingParamsSchema = z.strictObject({
  source: z.string().min(1).max(2048),
  skillNames: z
    .array(z.string().min(1).max(512))
    .max(CATALOG_SKILL_SOURCE_MAX_SKILLS),
  keepExisting: z.boolean(),
  _meta: Keyed,
});
export const CatalogSkillInstallReportingResultSchema = z.strictObject({
  outcomes: z
    .array(CatalogSkillInstallOutcomeSchema)
    .max(CATALOG_SKILL_SOURCE_MAX_SKILLS),
});

export const CatalogSkillPackageTreeEntrySchema = z.strictObject({
  path: z.string().min(1).max(4096),
  sha256: ContentHashSchema,
  mode: z.enum(['regular', 'execute']),
});
export const CatalogSkillPackageTreeSchema = z.strictObject({
  provider: z.enum(['claude', 'codex']),
  rootName: z.string().min(1).max(255),
  entries: z
    .array(CatalogSkillPackageTreeEntrySchema)
    .max(CATALOG_SKILL_PACKAGE_MAX_ENTRIES),
});
export const CatalogSkillPackageResourceSchema = z.strictObject({
  id: IdSchema,
  kind: z.enum(['standalone_skill', 'other']),
  displayName: z.string().max(512),
  tree: CatalogSkillPackageTreeSchema.nullable(),
});
export const CatalogSkillPackageMaterializeParamsSchema = z.strictObject({
  packageDigest: PackageDigestSchema,
  pipelineContentHash: ContentHashSchema,
  resources: z
    .array(CatalogSkillPackageResourceSchema)
    .max(CATALOG_SKILL_PACKAGE_MAX_RESOURCES),
  primarySkill: z
    .strictObject({
      localName: z.string().min(1).max(255),
      rootName: z.string().min(1).max(255),
    })
    .nullable(),
  reusableIds: z
    .array(IdSchema)
    .max(CATALOG_SKILL_PACKAGE_MAX_REUSABLE_IDS)
    .nullable(),
  requireNoPendingUninstall: z.boolean(),
  verifyStoredContext: z.boolean(),
  publishGateId: z.uuid().nullable(),
  _meta: Keyed,
});
export const CatalogSkillPackageReservedFolderSchema = z.strictObject({
  resourceId: IdSchema,
  localName: z.string().min(1).max(255),
  created: z.boolean(),
  files: z
    .array(
      z.strictObject({
        path: z.string().min(1).max(4096),
        sha256: ContentHashSchema,
      }),
    )
    .max(CATALOG_SKILL_PACKAGE_MAX_ENTRIES),
});
export const CatalogSkillPackageMaterializeResultSchema = z.strictObject({
  supportingFileCount: z.number().int().min(0).max(1_000_000),
  installedSkills: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(255),
        localName: z.string().min(1).max(255),
        resourceId: IdSchema,
      }),
    )
    .max(CATALOG_SKILL_PACKAGE_MAX_RESOURCES),
  uninstalledResourceLabels: z
    .array(z.string().max(512))
    .max(CATALOG_SKILL_PACKAGE_MAX_RESOURCES),
  keptLocalFiles: z
    .array(z.string().max(4096))
    .max(CATALOG_SKILL_PACKAGE_MAX_KEPT_FILES),
  keptLocalFilesTruncated: z.boolean(),
  reservedFolders: z
    .array(CatalogSkillPackageReservedFolderSchema)
    .max(CATALOG_SKILL_PACKAGE_MAX_RESOURCES),
  rollbackToken: IdSchema.nullable(),
});
export const CatalogSkillPackageRollbackParamsSchema = z.strictObject({
  rollbackToken: IdSchema,
  _meta: Keyed,
});
export const CatalogSkillPackageRollbackResultSchema = z.strictObject({
  rolledBack: z.boolean(),
});
export const CatalogSkillPackageRemoveFolderParamsSchema = z.strictObject({
  localName: z.string().min(1).max(255),
  files: z
    .array(
      z.strictObject({
        path: z.string().min(1).max(4096),
        sha256: ContentHashSchema,
      }),
    )
    .max(CATALOG_SKILL_PACKAGE_MAX_ENTRIES),
  _meta: Keyed,
});
export const CatalogSkillPackageRemoveFolderResultSchema = z.strictObject({
  outcome: z.enum(['removed', 'kept', 'missing']),
});

const EmptyResultSchema = z.strictObject({});

const shareLink = [
  'core.catalog.skillSaveFailed',
  'core.catalog.skillsUnavailable',
] as const;
const rawWrite = [
  'core.catalog.skillInvalid',
  'core.catalog.skillContextRefused',
  ...shareLink,
] as const;
const orgCopy = ['core.catalog.skillInvalid', ...shareLink] as const;
const installReporting = [
  'core.catalog.skillSourceInvalid',
  'core.catalog.skillInstallFailed',
  'core.catalog.skillsUnavailable',
] as const;

const storeWriteBase = {
  plane: 'core',
  domain: 'catalog',
  version: 1,
  placement: 'core-only',
  idempotency: 'keyed',
  requiredGrants: ['core.catalog.write'],
} as const;

export const CORE_CATALOG_SKILL_STORE_WRITE_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.skill.raw.write': defineCanopyInstruction({
      ...storeWriteBase,
      params: CatalogSkillRawWriteParamsSchema,
      result: CatalogSkillRawWriteResultSchema,
      error: keyedOperationErrorSchema(rawWrite),
    }),
    'core.catalog.skill.installReporting': defineCanopyInstruction({
      ...storeWriteBase,
      params: CatalogSkillInstallReportingParamsSchema,
      result: CatalogSkillInstallReportingResultSchema,
      error: keyedOperationErrorSchema(installReporting),
    }),
    'core.catalog.skill.remoteMetadata.write': defineCanopyInstruction({
      ...storeWriteBase,
      params: CatalogSkillRemoteMetadataWriteParamsSchema,
      result: EmptyResultSchema,
      error: keyedOperationErrorSchema(shareLink),
    }),
    'core.catalog.skill.remoteMetadata.clear': defineCanopyInstruction({
      ...storeWriteBase,
      params: CatalogSkillByRemoteIdParamsSchema,
      result: CatalogSkillRemoteMetadataClearResultSchema,
      error: keyedOperationErrorSchema(shareLink),
    }),
    'core.catalog.skill.cloudConsent.set': defineCanopyInstruction({
      ...storeWriteBase,
      params: CatalogSkillCloudConsentSetParamsSchema,
      result: EmptyResultSchema,
      error: keyedOperationErrorSchema(shareLink),
    }),
    'core.catalog.skill.cloudConsent.clear': defineCanopyInstruction({
      ...storeWriteBase,
      params: CatalogSkillByRemoteIdParamsSchema,
      result: EmptyResultSchema,
      error: keyedOperationErrorSchema(shareLink),
    }),
    'core.catalog.skill.orgCopy.write': defineCanopyInstruction({
      ...storeWriteBase,
      params: CatalogSkillOrgCopyWriteParamsSchema,
      result: EmptyResultSchema,
      error: keyedOperationErrorSchema(orgCopy),
    }),
    'core.catalog.skill.orgCopy.remove': defineCanopyInstruction({
      ...storeWriteBase,
      params: CatalogSkillOrgCopyRemoveParamsSchema,
      result: EmptyResultSchema,
      error: keyedOperationErrorSchema(orgCopy),
    }),
    'core.catalog.skill.package.materialize': defineCanopyInstruction({
      ...storeWriteBase,
      params: CatalogSkillPackageMaterializeParamsSchema,
      result: CatalogSkillPackageMaterializeResultSchema,
      error: keyedOperationErrorSchema(rawWrite),
    }),
    'core.catalog.skill.package.rollback': defineCanopyInstruction({
      ...storeWriteBase,
      params: CatalogSkillPackageRollbackParamsSchema,
      result: CatalogSkillPackageRollbackResultSchema,
      error: keyedOperationErrorSchema(shareLink),
    }),
    'core.catalog.skill.package.removeFolder': defineCanopyInstruction({
      ...storeWriteBase,
      params: CatalogSkillPackageRemoveFolderParamsSchema,
      result: CatalogSkillPackageRemoveFolderResultSchema,
      error: keyedOperationErrorSchema(orgCopy),
    }),
  });
