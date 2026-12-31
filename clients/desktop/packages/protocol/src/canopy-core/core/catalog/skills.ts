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
import { canopyJsonValueSchemaWithin } from '../../errors';
import { boundedRecord } from '../../bounded-record';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import { CATALOG_GRANTS } from './operations';
import { CoreWorkspaceContextSelectionSchema } from '../workspace/context';
import { McpServerStatusEntrySchema } from './mcp-server-schemas';
import { PipelinePackageReadinessRequirementSchema } from '../pipeline/packages';

const IdSchema = z.string().min(1).max(512);
const Keyed = CanopyRequestMetadataSchema.extend({ idempotencyKey: IdSchema });

export const CATALOG_SKILL_SOURCE_MAX_SKILLS = 5000;
export const CATALOG_SKILL_FRONTMATTER_VALUE_MAX_BYTES = 262_144;

export const CATALOG_SKILL_METADATA_MAX_ENTRIES = 256;

export const CatalogSkillFrontmatterSchema = z.record(
  z.string().max(512),
  canopyJsonValueSchemaWithin(CATALOG_SKILL_FRONTMATTER_VALUE_MAX_BYTES),
);

export const CatalogSkillRefSchema = z.strictObject({
  sourceId: IdSchema,
  skillName: IdSchema,
});
export type CatalogSkillRef = z.output<typeof CatalogSkillRefSchema>;

export const CATALOG_SKILL_RISK_LEVELS = [
  'safe',
  'low',
  'medium',
  'high',
  'critical',
  'unknown',
] as const;

const SkillContentHashSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const CatalogSkillCloudShareSchema = z.strictObject({
  role: z.enum(['author', 'recipient']),
  remoteId: IdSchema,
  linkedContentHash: SkillContentHashSchema.nullable(),
  localContentHash: SkillContentHashSchema.nullable(),
});
export type CatalogSkillCloudShare = z.output<
  typeof CatalogSkillCloudShareSchema
>;

const ShareScopeSchema = z.enum(['private', 'team', 'organization']);
const ShareTextSchema = z.string().max(4096);

export const CatalogSkillShareStateSchema = z.strictObject({
  author: z
    .strictObject({
      accountId: ShareTextSchema.optional(),
      remoteId: ShareTextSchema,
      contentHash: ShareTextSchema,
      shareScope: ShareScopeSchema,
      sharedAt: ShareTextSchema,
      publicLink: ShareTextSchema.optional(),
      ownerName: ShareTextSchema.optional(),
    })
    .optional(),
  install: z
    .strictObject({
      remoteId: ShareTextSchema,
      packageDigest: ShareTextSchema.optional(),
      replacementPending: z.boolean().optional(),
      shareScope: ShareScopeSchema,
      ownerContext: CoreWorkspaceContextSelectionSchema,
      contentHash: ShareTextSchema.optional(),
      authorizedAt: ShareTextSchema,
      sharedByName: ShareTextSchema.optional(),
      ownerName: ShareTextSchema.optional(),
      teamName: ShareTextSchema.optional(),
    })
    .optional(),
});
export type CatalogSkillShareState = z.output<
  typeof CatalogSkillShareStateSchema
>;

export const CatalogSkillRowSchema = z.strictObject({
  entryId: IdSchema,
  sourceId: IdSchema,
  skillName: IdSchema,
  description: z.string().max(4096),
  source: z.string().max(1024),
  origin: z.enum(['builtin', 'custom', 'installed']),
  installedAt: z.string().max(64),
  updatedAt: z.string().max(64),
  updateAvailable: z.boolean(),
  version: z
    .strictObject({
      skillFolderHash: z.string().max(128).nullable(),
      skillPath: z.string().max(4096),
    })
    .nullable(),
  cloudShare: CatalogSkillCloudShareSchema.optional(),
  shareState: CatalogSkillShareStateSchema.optional(),
});
export type CatalogSkillRow = z.output<typeof CatalogSkillRowSchema>;

export const CatalogSkillExpectedContextSchema = z.strictObject({
  accountId: IdSchema.nullable(),
  revision: z.number().int().min(0),
  context: CoreWorkspaceContextSelectionSchema,
});
export type CatalogSkillExpectedContext = z.output<
  typeof CatalogSkillExpectedContextSchema
>;

export const CatalogSkillListParamsSchema = z.strictObject({
  expectedContext: CatalogSkillExpectedContextSchema.optional(),
  includeShareState: z.boolean().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogSkillListResultSchema = z.strictObject({
  skills: z.array(CatalogSkillRowSchema).max(10000),
});

export const CatalogSkillReadParamsSchema = z.strictObject({
  skill: CatalogSkillRefSchema,
  expectedContext: CatalogSkillExpectedContextSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogSkillReadResultSchema = z.strictObject({
  entryId: IdSchema,
  frontmatter: CatalogSkillFrontmatterSchema,
  body: z.string().max(2_000_000),
  truncated: z.boolean(),
});

export const CatalogSkillFilesListParamsSchema = CatalogSkillReadParamsSchema;
export const CatalogSkillFilesListResultSchema = z.strictObject({
  entryId: IdSchema,
  files: z.array(z.string().min(1).max(4096)).max(501),
  truncated: z.boolean(),
});

export const CatalogSkillFileReadParamsSchema = z.strictObject({
  skill: CatalogSkillRefSchema,
  filePath: z.string().min(1).max(4096),
  expectedContext: CatalogSkillExpectedContextSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogSkillFileReadResultSchema = z.strictObject({
  entryId: IdSchema,
  content: z.string().max(524_288),
  truncated: z.boolean(),
  binary: z.boolean(),
});

export const CatalogSkillDiscoverParamsSchema = z.strictObject({
  source: z.string().min(1).max(2048),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogSkillDiscoverResultSchema = z.strictObject({
  source: z.string().max(512),
  skills: z
    .array(
      z.strictObject({
        name: z.string().max(512),
        description: z.string().max(4096),
        sourcePath: z.string().max(4096),
      }),
    )
    .max(CATALOG_SKILL_SOURCE_MAX_SKILLS),
  riskInfo: z.record(
    z.string().max(512),
    z.strictObject({
      level: z.enum(CATALOG_SKILL_RISK_LEVELS),
      socketAlerts: z.number().min(0).nullable(),
    }),
  ),
  hasMarketplace: z.boolean(),
  truncated: z.boolean(),
});
export type CatalogSkillDiscoverResult = z.output<
  typeof CatalogSkillDiscoverResultSchema
>;

export const CatalogSkillInstallParamsSchema = z.strictObject({
  source: z.string().min(1).max(2048),
  skillNames: z
    .array(z.string().min(1).max(512))
    .max(CATALOG_SKILL_SOURCE_MAX_SKILLS),
  _meta: Keyed,
});
export const CatalogSkillInstallResultSchema = z.strictObject({
  sourceId: IdSchema,
  entryIds: z.array(IdSchema).max(500),
  installedCount: z
    .number()
    .int()
    .min(0)
    .max(CATALOG_SKILL_SOURCE_MAX_SKILLS)
    .optional(),
});

export const CatalogSkillUpdateParamsSchema = z.strictObject({
  skill: CatalogSkillRefSchema,
  _meta: Keyed,
});
export const CatalogSkillUpdateResultSchema = z.strictObject({
  entryId: IdSchema,
});
export const CatalogSkillRemoveParamsSchema = CatalogSkillUpdateParamsSchema;
export const CatalogSkillRemoveResultSchema = CatalogSkillUpdateResultSchema;

export const CatalogSkillCustomSaveParamsSchema = z.strictObject({
  name: z.string().max(512),
  originalName: z.string().max(512).nullable(),
  description: z.string().max(65_536),
  body: z.string().max(2_000_000),
  extraMetadata: boundedRecord(
    z.record(z.string().max(512), z.string().max(65_536)),
    CATALOG_SKILL_METADATA_MAX_ENTRIES,
  ).nullable(),
  preservedMetadata: boundedRecord(
    CatalogSkillFrontmatterSchema,
    CATALOG_SKILL_METADATA_MAX_ENTRIES,
  ).nullable(),
  files: z
    .array(
      z.strictObject({
        path: z.string().max(4096),
        content: z.string().max(2_000_000).nullable(),
      }),
    )
    .max(1000)
    .nullable(),
  _meta: Keyed,
});
export type CatalogSkillCustomSaveParams = z.output<
  typeof CatalogSkillCustomSaveParamsSchema
>;
export const CatalogSkillCustomSaveResultSchema = z.strictObject({
  entryId: IdSchema,
  skillName: IdSchema,
});

export const CatalogSkillUpdatesCheckParamsSchema = z.strictObject({
  _meta: Keyed,
});
export const CATALOG_SKILL_UPDATES_MAX_COUNT = 100_000;

export const CatalogSkillUpdatesCheckResultSchema = z.strictObject({
  updates: z
    .array(
      z.strictObject({
        entryId: IdSchema,
        sourceId: IdSchema,
        skillName: IdSchema,
        updateAvailable: z.boolean(),
      }),
    )
    .max(10000),
  checkedCount: z
    .number()
    .int()
    .min(0)
    .max(CATALOG_SKILL_UPDATES_MAX_COUNT)
    .optional(),
  updateCount: z
    .number()
    .int()
    .min(0)
    .max(CATALOG_SKILL_UPDATES_MAX_COUNT)
    .optional(),
});

const READ = [
  'core.catalog.skillNotFound',
  'core.catalog.skillPathInvalid',
  'core.catalog.skillContextRefused',
  'core.catalog.skillsUnavailable',
] as const;
export const CORE_CATALOG_SKILL_CODES = {
  list: ['core.catalog.skillsUnavailable'],
  read: READ,
  filesList: READ,
  fileRead: READ,
  discover: [
    'core.catalog.skillSourceInvalid',
    'core.catalog.skillDiscoveryFailed',
  ],
  install: [
    'core.catalog.skillSourceInvalid',
    'core.catalog.skillInstallFailed',
  ],
  update: [
    'core.catalog.skillNotFound',
    'core.catalog.skillReadOnly',
    'core.catalog.skillPathInvalid',
    'core.catalog.skillContextRefused',
    'core.catalog.skillUpdateFailed',
  ],
  remove: [
    'core.catalog.skillReadOnly',
    'core.catalog.skillPathInvalid',
    'core.catalog.skillContextRefused',
    'core.catalog.skillRemoveFailed',
  ],
  customSave: [
    'core.catalog.skillInvalid',
    'core.catalog.skillNameTaken',
    'core.catalog.skillNotFound',
    'core.catalog.skillPathInvalid',
    'core.catalog.skillContextRefused',
    'core.catalog.skillSaveFailed',
  ],
  updatesCheck: ['core.catalog.skillUpdateCheckFailed'],
} as const;

export const CORE_CATALOG_SKILL_CONTEXT_REVISION = 2;
export const CORE_CATALOG_SKILL_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.catalog.skill.list': CORE_CATALOG_SKILL_CONTEXT_REVISION,
  'core.catalog.skill.read': CORE_CATALOG_SKILL_CONTEXT_REVISION,
  'core.catalog.skill.files.list': CORE_CATALOG_SKILL_CONTEXT_REVISION,
  'core.catalog.skill.file.read': CORE_CATALOG_SKILL_CONTEXT_REVISION,
};

export const CORE_CATALOG_SKILL_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.catalog.skill.list': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogSkillListParamsSchema,
      result: CatalogSkillListResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_SKILL_CODES.list),
    }),
    'core.catalog.skill.read': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogSkillReadParamsSchema,
      result: CatalogSkillReadResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_SKILL_CODES.read),
    }),
    'core.catalog.skill.files.list': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogSkillFilesListParamsSchema,
      result: CatalogSkillFilesListResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_SKILL_CODES.filesList),
    }),
    'core.catalog.skill.file.read': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogSkillFileReadParamsSchema,
      result: CatalogSkillFileReadResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_SKILL_CODES.fileRead),
    }),
    'core.catalog.skill.discover': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogSkillDiscoverParamsSchema,
      result: CatalogSkillDiscoverResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_SKILL_CODES.discover),
    }),
  },
);

export const CORE_CATALOG_SKILL_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.skill.install': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogSkillInstallParamsSchema,
      result: CatalogSkillInstallResultSchema,
      error: keyedOperationErrorSchema(CORE_CATALOG_SKILL_CODES.install),
    }),
    'core.catalog.skill.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogSkillUpdateParamsSchema,
      result: CatalogSkillUpdateResultSchema,
      error: keyedOperationErrorSchema(CORE_CATALOG_SKILL_CODES.update),
    }),
    'core.catalog.skill.remove': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogSkillRemoveParamsSchema,
      result: CatalogSkillRemoveResultSchema,
      error: keyedOperationErrorSchema(CORE_CATALOG_SKILL_CODES.remove),
    }),
    'core.catalog.skill.custom.save': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogSkillCustomSaveParamsSchema,
      result: CatalogSkillCustomSaveResultSchema,
      error: keyedOperationErrorSchema(CORE_CATALOG_SKILL_CODES.customSave),
    }),
    'core.catalog.skill.updates.check': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogSkillUpdatesCheckParamsSchema,
      result: CatalogSkillUpdatesCheckResultSchema,
      error: keyedOperationErrorSchema(CORE_CATALOG_SKILL_CODES.updatesCheck),
    }),
  });

export const CATALOG_SKILL_PUBLISHER_MAX_ROWS = 5000;

export const CatalogSkillPublisherListParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogSkillPublisherListResultSchema = z.strictObject({
  skills: z
    .array(
      z.strictObject({
        externalId: z.string().uuid(),
        name: z.string().min(1).max(512),
        description: z.string().max(65_536),
        publisher: z.string().min(1).max(512),
      }),
    )
    .max(CATALOG_SKILL_PUBLISHER_MAX_ROWS),
});

export const CATALOG_SKILL_DEPENDENCIES_MAX = 50;
export const CatalogSkillDependencyReadinessParamsSchema = z.strictObject({
  dependencies: z
    .array(
      z.strictObject({
        kind: z.enum(['mcp', 'plugin']),
        name: z.string().min(1).max(200),
      }),
    )
    .max(CATALOG_SKILL_DEPENDENCIES_MAX),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CatalogSkillDependencyReadinessResultSchema = z.strictObject({
  readiness: z.strictObject({
    status: z.enum(['ready', 'setup_required']),
    requirements: z
      .array(PipelinePackageReadinessRequirementSchema)
      .max(CATALOG_SKILL_DEPENDENCIES_MAX),
  }),
  mcpStatuses: z
    .array(McpServerStatusEntrySchema)
    .max(CATALOG_SKILL_DEPENDENCIES_MAX),
});

export const CORE_CATALOG_SKILL_PEER_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.skill.publisher.list': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogSkillPublisherListParamsSchema,
      result: CatalogSkillPublisherListResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_SKILL_CODES.list),
    }),
    'core.catalog.skill.dependencyReadiness.get': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogSkillDependencyReadinessParamsSchema,
      result: CatalogSkillDependencyReadinessResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_SKILL_CODES.list),
    }),
  });
