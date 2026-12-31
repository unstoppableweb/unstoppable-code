import { z } from 'zod';
import { boundedRecord } from '../../bounded-record';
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
import {
  CanopyErrorPayloadSchema,
  CanopyRetryDirectiveSchema,
  type CanopyErrorPayload,
} from '../../errors';
import { inherentOperationErrorSchema } from '../shared';
import { SHARED_PIPELINE_MAX_YAML_BYTES } from '../pipeline/shared';
import { InstalledItemRefSchema } from '../../../installed-items';
import { InvocableInventoryPluginRefSchema } from './invocable-inventory';
import {
  PIPELINE_PACKAGE_MAX_FILE_BYTES,
  PIPELINE_PACKAGE_MAX_FILES,
  PIPELINE_PACKAGE_MAX_INVOCATION_DISMISSALS,
  isDismissibleInvocationToken,
} from '../../../pipelines/package';

// ---------------------------------------------------------------------------
// Pipeline / Capability Package Analysis Registry on core-daemon (CAN-9911).
//
// `core-daemon` is the sole owner of live capability package analysis records:
// bounded capacity, TTL expiry, cancellation, cloud-copy account/audience
// binding, consent-fact / resource / subject inspection, filesystem staleness
// verification, optional-resource manifest closure selection, SKILL.md secret
// scanning, and verified sha256 blob retrieval for upload commit.
//
// Only Electron main's proven non-window desktop peer holds
// `core.catalog.packageAnalysis.manage`; renderer windows, the CLI, Remote
// Control, and other same-user peers never receive this grant.
// ---------------------------------------------------------------------------

/** Only the launching desktop's proven peer holds this grant. */
export const CORE_CATALOG_PACKAGE_ANALYSIS_GRANT =
  'core.catalog.packageAnalysis.manage' as const;

export const CORE_CATALOG_PACKAGE_ANALYSIS_ERROR_CODES = [
  'core.catalog.packageAnalysis.invalidRecord',
  'core.catalog.packageAnalysis.conflict',
  'core.catalog.packageAnalysis.blobHashMismatch',
  'core.catalog.packageAnalysis.sizeLimitExceeded',
  'core.catalog.packageAnalysis.notFound',
  'core.catalog.packageAnalysis.blobNotFound',
  'core.catalog.packageAnalysis.missing',
  'core.catalog.packageAnalysis.blocked',
  'core.catalog.packageAnalysis.stale',
  'core.catalog.packageAnalysis.cloudCopyMismatch',
  'core.catalog.packageAnalysis.secretDetected',
  'core.catalog.packageAnalysis.cloudCapabilityUnavailable',
  'core.catalog.packageAnalysis.cloudAccountMismatch',
  'core.catalog.packageAnalysis.cloudUnauthenticated',
  'core.catalog.packageAnalysis.cloudUploadFailed',
] as const;

export type CoreCatalogPackageAnalysisErrorCode =
  (typeof CORE_CATALOG_PACKAGE_ANALYSIS_ERROR_CODES)[number];

const MAX_PACKAGE_ITEMS = 4_096;
const MAX_REGISTER_BLOBS = PIPELINE_PACKAGE_MAX_FILES + 64;
const MAX_SOURCE_STATS = 8_192;
const MAX_SOURCE_DIRECTORIES = 8_192;
const MAX_DIRECTORY_ENTRIES = Number.MAX_SAFE_INTEGER;
const MAX_BASE64_BLOB_CHARS =
  Math.ceil((PIPELINE_PACKAGE_MAX_FILE_BYTES * 4) / 3) + 4;

const analysisIdSchema = z.string().min(1).max(512);
const shortText = z.string().min(1).max(512);
const packagePath = z.string().min(1).max(1_024);
const optionalEmptyPackagePath = z.string().max(1_024);
const longText = z.string().max(4_096);
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
const noNulPath = z
  .string()
  .min(1)
  .max(4_096)
  .refine((value) => !value.includes('\0'), 'Path must not contain NUL bytes.');

const isoTimestamp = z
  .string()
  .min(1)
  .max(64)
  .refine((value) => Number.isFinite(Date.parse(value)), 'Invalid timestamp.');

const PACKAGE_RESOURCE_KINDS = [
  'standalone_skill',
  'plugin_skill',
  'plugin_command',
  'plugin_agent',
  'pipeline_action',
  'child_pipeline',
  'automation_pipeline',
  'file_asset',
  'pipeline_definition',
  'automation_definition',
  'agent_definition',
  'hook_definition',
] as const;

const PACKAGE_BLOCKER_CODES = [
  'SOURCE_PATH_ESCAPE',
  'SYMLINK_BLOCKED',
  'SUSPECTED_SECRET',
  'EXPORT_DENIED_FILE',
  'NATIVE_EXECUTABLE_BLOCKED',
  'OPAQUE_EXECUTABLE_BLOCKED',
  'MISSING_DEPENDENCY_SOURCE',
  'DEPENDENCY_SOURCE_UNREADABLE',
  'UNRESOLVED_INVOCATION',
  'AMBIGUOUS_INVOCATION',
  'PACKAGE_LIMIT_EXCEEDED',
  'INVALID_PACKAGE',
  'UNRESOLVED_CHILD_PIPELINE_REF',
  'LOCAL_ONLY_PIPELINE_TRIGGER',
  'AMBIGUOUS_PIPELINE_REFERENCE',
  'DEPENDENCY_HAS_INSTALLED_PACKAGE',
  'DUPLICATE_PIPELINE_KEY',
  'ASSETS_REQUIRE_AUTOMATION_SHARE',
  'ASSETS_ON_PACKAGED_CHILD',
  'ASSETS_NOT_ALLOWED_FOR_PUBLIC',
  'ASSET_OVERLAPS_LOCAL_STATE',
  'ASSET_PATH_OUTSIDE_HOME',
  'MISSING_REQUIRED_ASSET',
] as const;

const WITHHELD_REASONS = [
  'denied_name',
  'git_directory',
  'symlink',
  'suspected_secret',
  'missing_optional_asset',
  'git_ignored',
] as const;

const MEMBER_WITHHELD_REASONS = [
  'denied_name',
  'git_directory',
  'symlink',
  'suspected_secret',
  'git_ignored',
] as const;

const AffectedStepSchema = z.strictObject({
  jobId: shortText,
  stepId: shortText,
});

const CatalogPackageEnvironmentRequirementSchema = z.strictObject({
  id: shortText,
  kind: z.enum(['connector', 'mcp', 'model', 'command', 'runtime']),
  displayName: z.string().min(1).max(1_024),
  required: z.boolean(),
  affectedSteps: z.array(AffectedStepSchema).max(MAX_PACKAGE_ITEMS),
  setupHint: longText,
});

const CatalogPackagePublisherNoteSchema = z.strictObject({
  id: shortText,
  kind: z.literal('not_a_command'),
  label: z.string().min(1).max(1_024),
  affectedSteps: z.array(AffectedStepSchema).max(MAX_PACKAGE_ITEMS),
});

const CatalogPackageSummaryResourceSchema = z.strictObject({
  id: shortText,
  displayName: z.string().min(1).max(1_024),
  kind: z.enum(PACKAGE_RESOURCE_KINDS),
  sourceLabel: z.string().min(1).max(1_024),
  fileCount: z.number().int().min(0),
  totalBytes: z.number().int().min(0),
  affectedSteps: z.array(AffectedStepSchema).max(MAX_PACKAGE_ITEMS),
  executableFiles: z.array(packagePath).max(MAX_PACKAGE_ITEMS).optional(),
});

const CatalogPackageSummaryBaseSchema = z.strictObject({
  version: z.literal(1),
  resources: z
    .array(CatalogPackageSummaryResourceSchema)
    .max(MAX_PACKAGE_ITEMS),
  environmentRequirements: z
    .array(CatalogPackageEnvironmentRequirementSchema)
    .max(MAX_PACKAGE_ITEMS),
  publisherNotes: z
    .array(CatalogPackagePublisherNoteSchema)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  totalFiles: z.number().int().min(0),
  totalBytes: z.number().int().min(0),
});

const CatalogPackageFileEntrySchema = z.strictObject({
  path: packagePath,
  sha256: shortText,
  size: z.number().int().min(0),
  mode: z.enum(['read', 'execute']),
});

const CatalogPackageTreeSchema = z.strictObject({
  provider: z.enum(['claude', 'codex']),
  runtimeKind: z.enum([
    'plugin_fragment',
    'standalone_skill',
    'automation_pipeline',
    'pipeline_asset',
  ]),
  rootName: shortText,
  entries: z
    .array(CatalogPackageFileEntrySchema)
    .max(PIPELINE_PACKAGE_MAX_FILES),
});

const CatalogPackageInstalledItemRefSchema = z.union([
  InstalledItemRefSchema.options[0],
  InstalledItemRefSchema.options[1],
]);

export const CatalogPackageResourceSchema = z.strictObject({
  installedItemRef: CatalogPackageInstalledItemRefSchema.optional(),
  id: shortText,
  kind: z.enum(PACKAGE_RESOURCE_KINDS),
  displayName: z.string().min(1).max(1_024),
  sourceLabel: z.string().min(1).max(1_024),
  sourceVisibility: z.enum(['builtin', 'public', 'private', 'local']),
  invocationKeys: z.array(z.string().min(1).max(1_024)).max(MAX_PACKAGE_ITEMS),
  dependencyResourceIds: z.array(shortText).max(MAX_PACKAGE_ITEMS),
  trees: z.array(CatalogPackageTreeSchema).max(MAX_PACKAGE_ITEMS),
  pipelineKey: shortText.optional(),
  pipelineContentHash: shortText.optional(),
  assetId: shortText.optional(),
  installMode: z.enum(['seed', 'replace']).optional(),
  required: z.boolean().optional(),
});

export const CatalogPackageBindingSchema = z.union([
  z.strictObject({
    jobId: shortText,
    stepId: shortText,
    resourceIds: z.array(shortText).max(MAX_PACKAGE_ITEMS),
  }),
  z.strictObject({
    target: z.literal('subject'),
    resourceIds: z.array(shortText).max(MAX_PACKAGE_ITEMS),
  }),
]);

export const CatalogPackageManifestV1Schema = z.strictObject({
  version: z.literal(1),
  pipelineContentHash: shortText,
  resources: z.array(CatalogPackageResourceSchema).max(MAX_PACKAGE_ITEMS),
  bindings: z.array(CatalogPackageBindingSchema).max(MAX_PACKAGE_ITEMS),
  environmentRequirements: z
    .array(CatalogPackageEnvironmentRequirementSchema)
    .max(MAX_PACKAGE_ITEMS),
  publisherNotes: z
    .array(CatalogPackagePublisherNoteSchema)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  totalFiles: z.number().int().min(0),
  totalBytes: z.number().int().min(0),
});

const CatalogPackageInvocationDismissalSchema = z.strictObject({
  provider: z.enum(['claude', 'codex']),
  token: z.string().min(1).max(256),
});

const CatalogPackageReferenceDismissalSchema = z.strictObject({
  kind: z.enum(['pipeline_reference', 'child_pipeline_ref']),
  token: z.string().min(1).max(1_024),
});

const CatalogPackageAnalysisBlockerSchema = z.strictObject({
  code: z.enum(PACKAGE_BLOCKER_CODES),
  subject: z.string().max(1_024).optional(),
  origin: z.enum(['direct', 'transitive']).optional(),
  message: longText,
  relativePath: optionalEmptyPackagePath.optional(),
  limit: z.enum(['file_size', 'file_count', 'total_size']).optional(),
  errno: shortText.optional(),
  jobId: shortText.optional(),
  stepId: shortText.optional(),
  occurrences: z.array(AffectedStepSchema).max(MAX_PACKAGE_ITEMS),
  dismissal: CatalogPackageInvocationDismissalSchema.optional(),
  referenceDismissal: CatalogPackageReferenceDismissalSchema.optional(),
});

const CatalogPackagePromptSpanSchema = z.strictObject({
  textStart: z.number().int().min(0),
  text: z.string().min(1).max(1_024),
});

const CatalogPackagePackagedPipelineSchema = z.strictObject({
  key: shortText,
  resourceId: shortText,
  name: z.string().min(1).max(1_024),
  pipelineContentHash: shortText,
  source: z.enum(['user', 'project']),
  isActionPipeline: z.boolean(),
  optional: z.boolean(),
  promptSpans: z.array(CatalogPackagePromptSpanSchema).max(MAX_PACKAGE_ITEMS),
});

const CatalogPackageWithheldFileSchema = z.strictObject({
  pipelineKey: shortText,
  assetId: shortText,
  relativePath: optionalEmptyPackagePath,
  reason: z.enum(WITHHELD_REASONS),
});

const CatalogPackageWithheldMemberFileSchema = z.strictObject({
  rootName: shortText,
  relativePath: packagePath,
  reason: z.enum(MEMBER_WITHHELD_REASONS),
});

export const CatalogPackageAnalysisSummarySchema = z.strictObject({
  analysisId: analysisIdSchema,
  state: z.enum(['ready', 'blocked']),
  pipelineContentHash: shortText,
  manifest: CatalogPackageManifestV1Schema.optional(),
  package: CatalogPackageSummaryBaseSchema.optional(),
  blockers: z.array(CatalogPackageAnalysisBlockerSchema).max(MAX_PACKAGE_ITEMS),
  dismissedInvocations: z
    .array(CatalogPackageInvocationDismissalSchema)
    .max(PIPELINE_PACKAGE_MAX_INVOCATION_DISMISSALS)
    .optional(),
  dismissedReferences: z
    .array(CatalogPackageReferenceDismissalSchema)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  packagedPipelines: z
    .array(CatalogPackagePackagedPipelineSchema)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  withheldFiles: z
    .array(CatalogPackageWithheldFileSchema)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  withheldMemberFiles: z
    .array(CatalogPackageWithheldMemberFileSchema)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  gitIgnoreCheck: z.enum(['checked', 'unavailable']).optional(),
  unpackageableSelectionLabels: z
    .array(longText)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  repoLocalScope: z
    .strictObject({
      entryCount: z.number().int().min(0),
      scannedDirectoryCount: z.number().int().min(0),
    })
    .optional(),
  expiresAt: isoTimestamp,
});

export const CatalogPackageAnalysisCloudCopyAudienceSchema = z.enum([
  'private',
  'public_link',
  'team',
  'organization',
]);

export const CatalogPackageAnalysisCloudCopySubjectSchema = z.strictObject({
  kind: z.literal('plugin'),
  marketplaceId: shortText,
  pluginName: shortText,
});

export const CatalogPackageAnalysisSkillMetaSchema = z.strictObject({
  sourceId: shortText,
  skillName: shortText,
  rawSkill: z.string().max(PIPELINE_PACKAGE_MAX_FILE_BYTES),
  cloudCopy: z.literal(true).optional(),
});

export const CatalogPackageAnalysisShareSourceSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('stored'),
      id: shortText,
      source: z.enum(['user', 'bundled', 'curated']).optional(),
    }),
    z.strictObject({
      kind: z.literal('project'),
      projectId: shortText,
      worktreeId: shortText,
      repoId: shortText.optional(),
      pipelineFilePath: z.string().min(1).max(4_096),
    }),
  ],
);

export const CatalogPackageAnalysisSourceStatSchema = z.strictObject({
  path: noNulPath,
  size: z.number().int().min(0),
  mtimeMs: z.number().finite(),
  sha256: sha256Hex,
});

export const CatalogPackageAnalysisSourceDirectorySchema = z.strictObject({
  path: noNulPath,
  entriesSha256: sha256Hex,
  entryCount: z.number().int().min(0).max(MAX_DIRECTORY_ENTRIES),
  missing: z.literal(true).optional(),
});

export const CatalogPackageAnalysisBlobEntrySchema = z.strictObject({
  sha256: sha256Hex,
  dataBase64: z.string().max(MAX_BASE64_BLOB_CHARS),
});

export const CatalogPackageAnalysisPublisherNoteSourceSchema = z.strictObject({
  direct: z.boolean(),
  resourceIds: z.array(shortText).max(MAX_PACKAGE_ITEMS),
});

export const CatalogPackageAnalysisRegisterParamsSchema = z.strictObject({
  summary: CatalogPackageAnalysisSummarySchema,
  optionalBindings: z.array(CatalogPackageBindingSchema).max(MAX_PACKAGE_ITEMS),
  publisherNoteSources: boundedRecord(
    z.record(shortText, CatalogPackageAnalysisPublisherNoteSourceSchema),
    MAX_PACKAGE_ITEMS,
  ).optional(),
  blobs: z.array(CatalogPackageAnalysisBlobEntrySchema).max(MAX_REGISTER_BLOBS),
  sourceStats: z
    .array(CatalogPackageAnalysisSourceStatSchema)
    .max(MAX_SOURCE_STATS),
  sourceDirectories: z
    .array(CatalogPackageAnalysisSourceDirectorySchema)
    .max(MAX_SOURCE_DIRECTORIES),
  secretRefusal: z.string().max(4_096).optional(),
  shareSource: CatalogPackageAnalysisShareSourceSchema.optional(),
  shareBytes: z.string().max(SHARED_PIPELINE_MAX_YAML_BYTES).optional(),
  cloudCopy: CatalogPackageAnalysisCloudCopySubjectSchema.optional(),
  skill: CatalogPackageAnalysisSkillMetaSchema.optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});

/** Upper bound on the inventory skills a subject analysis may resolve against. */
const MAX_SUBJECT_ALLOWED_SKILLS = 8_192;
const MAX_SUBJECT_EXTRA_DISABLED_PLUGINS = 4_096;

/**
 * The subject a `core.catalog.packageAnalysis.analyzeSubject` call analyzes
 * (CAN-9911). Its dismissals are kept under the same `<kind>:<id>` subject
 * scope Electron main used, so saved choices carry over.
 */
export const CatalogPackageAnalysisSubjectSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({ kind: z.literal('blueprint'), id: shortText }),
    z.strictObject({ kind: z.literal('collection'), id: shortText }),
    z.strictObject({ kind: z.literal('plugin-reference'), id: shortText }),
  ],
);

/**
 * Package analysis of a Blueprint, Collection or shared plugin reference on
 * core-daemon (CAN-9911). The daemon loads its own invocable inventory,
 * resolves member source folders from its own data root, keeps the subject's
 * dismissals in its own store, scans the files and registers the result.
 *
 * The caller (Electron main's proven peer only) supplies, as data, what only
 * it holds today: the selections left after its installed-item policy and
 * account connector resolution, the connector requirements, and its skill
 * resource-context decision as the closed set of inventory skills the subject
 * may resolve against. An inventory skill outside `allowedSkillKeys` is never
 * read, so a skill the decision did not cover fails closed.
 */
export const CatalogPackageAnalysisAnalyzeSubjectParamsSchema = z.strictObject({
  subject: CatalogPackageAnalysisSubjectSchema,
  /**
   * The caller's order of this request among its requests for the subject,
   * fixed before it does any work: `epoch` names one caller process and
   * `sequence` grows with each request. Within an epoch only the highest
   * sequence the host has seen may save dismissals, whatever order the
   * requests arrive in; a request from a new epoch starts a new order.
   */
  order: z.strictObject({
    epoch: shortText,
    sequence: z.number().int().min(0),
  }),
  /** The subject's own bytes; the manifest is keyed to their hash. */
  rawContent: z.string().max(SHARED_PIPELINE_MAX_YAML_BYTES),
  /** `reference` returns requirements only, never packaged files. */
  mode: z.enum(['package', 'reference']),
  selections: z.strictObject({
    skillRefs: z
      .array(z.strictObject({ sourceId: shortText, skillName: shortText }))
      .max(MAX_PACKAGE_ITEMS),
    pluginRefs: z
      .array(InvocableInventoryPluginRefSchema)
      .max(MAX_PACKAGE_ITEMS),
  }),
  environmentRequirements: z
    .array(CatalogPackageEnvironmentRequirementSchema)
    .max(MAX_PACKAGE_ITEMS),
  unpackageableSelectionLabels: z.array(longText).max(MAX_PACKAGE_ITEMS),
  inventory: z.strictObject({
    includeDisabled: z.boolean(),
    extraDisabledPluginRefs: z
      .array(InvocableInventoryPluginRefSchema)
      .max(MAX_SUBJECT_EXTRA_DISABLED_PLUGINS),
    /** `<sourceId>/<skillName>` of every inventory skill the caller allows. */
    allowedSkillKeys: z.array(shortText).max(MAX_SUBJECT_ALLOWED_SKILLS),
  }),
  /** Saved as the subject's dismissals; tokens as the dismissal store takes them. */
  dismissedInvocations: z
    .array(
      z.strictObject({
        provider: z.enum(['claude', 'codex']),
        token: z
          .string()
          .max(128)
          .refine(
            isDismissibleInvocationToken,
            'Not a dismissible invocation token',
          ),
      }),
    )
    .max(PIPELINE_PACKAGE_MAX_INVOCATION_DISMISSALS)
    .optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});

export const CatalogPackageAnalysisAnalyzeSubjectResultSchema =
  CatalogPackageAnalysisSummarySchema;

export const CatalogPackageAnalysisRegisterResultSchema = z.strictObject({
  analysisId: analysisIdSchema,
  expiresAt: isoTimestamp,
});

export const CatalogPackageAnalysisCancelParamsSchema = z.strictObject({
  analysisId: analysisIdSchema,
  _meta: CanopyRequestMetadataSchema.optional(),
});

export const CatalogPackageAnalysisCancelResultSchema = z.strictObject({
  removed: z.boolean(),
});

export const CatalogPackageAnalysisBindCloudCopyParamsSchema = z.strictObject({
  analysisId: analysisIdSchema,
  accountId: shortText,
  audience: CatalogPackageAnalysisCloudCopyAudienceSchema,
  _meta: CanopyRequestMetadataSchema.optional(),
});

export const CatalogPackageAnalysisBindCloudCopyResultSchema = z.strictObject({
  bound: z.boolean(),
});

export const CatalogPackageAnalysisConsentFactsSchema = z.strictObject({
  contentHash: shortText,
  ready: z.boolean(),
  files: z.array(z.string().max(2_048)).max(PIPELINE_PACKAGE_MAX_FILES * 2),
  withheld: z.array(z.string().max(2_048)).max(MAX_PACKAGE_ITEMS * 2),
  secretRefusal: z.string().max(4_096).optional(),
});

export const CatalogPackageAnalysisSkillSubjectSchema = z.strictObject({
  sourceId: shortText,
  skillName: shortText,
  contentHash: shortText,
  accountId: shortText.nullable(),
  audience: CatalogPackageAnalysisCloudCopyAudienceSchema.nullable(),
  cloudCopy: z.boolean(),
});

export const CatalogPackageAnalysisInspectParamsSchema = z.strictObject({
  analysisId: analysisIdSchema,
  selectedOptionalResourceIds: z
    .array(shortText)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CatalogPackageAnalysisInspectResultSchema = z.discriminatedUnion(
  'found',
  [
    z.strictObject({
      found: z.literal(false),
    }),
    z.strictObject({
      found: z.literal(true),
      consentFacts: CatalogPackageAnalysisConsentFactsSchema,
      resources: z.array(CatalogPackageResourceSchema).max(MAX_PACKAGE_ITEMS),
      skillSubject: CatalogPackageAnalysisSkillSubjectSchema.nullable(),
      optionalBindings: z
        .array(CatalogPackageBindingSchema)
        .max(MAX_PACKAGE_ITEMS),
      publisherNoteSources: boundedRecord(
        z.record(shortText, CatalogPackageAnalysisPublisherNoteSourceSchema),
        MAX_PACKAGE_ITEMS,
      ).optional(),
      shareSource: CatalogPackageAnalysisShareSourceSchema.optional(),
      hasShareBytes: z.boolean().optional(),
    }),
  ],
);

export const CatalogPackageAnalysisPrepareCommitParamsSchema = z.strictObject({
  analysisId: analysisIdSchema,
  selectedOptionalResourceIds: z.array(shortText).max(MAX_PACKAGE_ITEMS),
  cloudCopyOf: CatalogPackageAnalysisCloudCopySubjectSchema.optional(),
  cloudCopyAccountId: shortText.optional(),
  cloudCopyAudience: CatalogPackageAnalysisCloudCopyAudienceSchema.optional(),
  expectedShareSource: CatalogPackageAnalysisShareSourceSchema.optional(),
  checkSkillSecret: z.boolean().optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});

export const CatalogPackageAnalysisPrepareCommitResultSchema =
  z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('ready'),
      manifest: CatalogPackageManifestV1Schema,
      shareBytes: z.string().max(SHARED_PIPELINE_MAX_YAML_BYTES).optional(),
    }),
    z.strictObject({
      status: z.literal('missing'),
    }),
    z.strictObject({
      status: z.literal('cloud_copy_mismatch'),
    }),
    z.strictObject({
      status: z.literal('share_source_mismatch'),
    }),
    z.strictObject({
      status: z.literal('blocked'),
      secretRefusal: z.string().max(4_096).optional(),
    }),
    z.strictObject({
      status: z.literal('stale'),
    }),
    z.strictObject({
      status: z.literal('skill_secret_detected'),
      message: z.string().min(1).max(4_096),
    }),
  ]);

export const CatalogPackageAnalysisReadBlobParamsSchema = z.strictObject({
  analysisId: analysisIdSchema,
  sha256: sha256Hex,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CatalogPackageAnalysisReadBlobResultSchema = z.strictObject({
  dataBase64: z.string().max(MAX_BASE64_BLOB_CHARS),
});

export const CatalogPackageAnalysisCommitParamsSchema = z.strictObject({
  analysisId: analysisIdSchema,
  selectedOptionalResourceIds: z
    .array(shortText)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  requiredCapability: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]{0,127}$/)
    .optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});

export const CatalogPackageAnalysisCommitResultSchema = z.strictObject({
  capabilityPackage: z.strictObject({
    version: z.literal(1),
    digest: z.string().min(1).max(256),
  }),
  committedPackageUploadId: z.string().min(1).max(256),
});

const CatalogPackageAnalysisErrorSchema = inherentOperationErrorSchema(
  CORE_CATALOG_PACKAGE_ANALYSIS_ERROR_CODES,
);

const CatalogPackageAnalysisCommitRetryDirectiveSchema = z.discriminatedUnion(
  'kind',
  [
    CanopyRetryDirectiveSchema.options[0],
    CanopyRetryDirectiveSchema.options[3],
  ],
);

const CatalogPackageAnalysisCommitErrorSchema: z.ZodType<CanopyErrorPayload> =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_CATALOG_PACKAGE_ANALYSIS_ERROR_CODES).optional(),
    retry: CatalogPackageAnalysisCommitRetryDirectiveSchema,
  });

export const CORE_CATALOG_PACKAGE_ANALYSIS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.packageAnalysis.inspect': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CATALOG_PACKAGE_ANALYSIS_GRANT],
      params: CatalogPackageAnalysisInspectParamsSchema,
      result: CatalogPackageAnalysisInspectResultSchema,
      error: CatalogPackageAnalysisErrorSchema,
    }),
    'core.catalog.packageAnalysis.readBlob': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CATALOG_PACKAGE_ANALYSIS_GRANT],
      params: CatalogPackageAnalysisReadBlobParamsSchema,
      result: CatalogPackageAnalysisReadBlobResultSchema,
      error: CatalogPackageAnalysisErrorSchema,
    }),
  });

export const CORE_CATALOG_PACKAGE_ANALYSIS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.packageAnalysis.register': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CATALOG_PACKAGE_ANALYSIS_GRANT],
      params: CatalogPackageAnalysisRegisterParamsSchema,
      result: CatalogPackageAnalysisRegisterResultSchema,
      error: CatalogPackageAnalysisErrorSchema,
    }),
    'core.catalog.packageAnalysis.cancel': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CATALOG_PACKAGE_ANALYSIS_GRANT],
      params: CatalogPackageAnalysisCancelParamsSchema,
      result: CatalogPackageAnalysisCancelResultSchema,
      error: CatalogPackageAnalysisErrorSchema,
    }),
    'core.catalog.packageAnalysis.bindCloudCopy': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CATALOG_PACKAGE_ANALYSIS_GRANT],
      params: CatalogPackageAnalysisBindCloudCopyParamsSchema,
      result: CatalogPackageAnalysisBindCloudCopyResultSchema,
      error: CatalogPackageAnalysisErrorSchema,
    }),
    'core.catalog.packageAnalysis.prepareCommit': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_CATALOG_PACKAGE_ANALYSIS_GRANT],
      params: CatalogPackageAnalysisPrepareCommitParamsSchema,
      result: CatalogPackageAnalysisPrepareCommitResultSchema,
      error: CatalogPackageAnalysisErrorSchema,
    }),
    'core.catalog.packageAnalysis.analyzeSubject': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 2,
      placement: 'core-only',
      // Saves dismissals: a replay could undo a later request's choice.
      idempotency: 'none',
      requiredGrants: [CORE_CATALOG_PACKAGE_ANALYSIS_GRANT],
      params: CatalogPackageAnalysisAnalyzeSubjectParamsSchema,
      result: CatalogPackageAnalysisAnalyzeSubjectResultSchema,
      error: CatalogPackageAnalysisErrorSchema,
    }),
    'core.catalog.packageAnalysis.commit': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_CATALOG_PACKAGE_ANALYSIS_GRANT],
      params: CatalogPackageAnalysisCommitParamsSchema,
      result: CatalogPackageAnalysisCommitResultSchema,
      error: CatalogPackageAnalysisCommitErrorSchema,
    }),
  });

export const CORE_CATALOG_PACKAGE_ANALYSIS_OPERATIONS = [
  'core.catalog.packageAnalysis.register',
  'core.catalog.packageAnalysis.cancel',
  'core.catalog.packageAnalysis.bindCloudCopy',
  'core.catalog.packageAnalysis.inspect',
  'core.catalog.packageAnalysis.prepareCommit',
  'core.catalog.packageAnalysis.readBlob',
  'core.catalog.packageAnalysis.commit',
  'core.catalog.packageAnalysis.analyzeSubject',
] as const;

export type CatalogPackageManifestV1 = z.output<
  typeof CatalogPackageManifestV1Schema
>;
export type CatalogPackageAnalysisSummary = z.output<
  typeof CatalogPackageAnalysisSummarySchema
>;
export type CatalogPackageAnalysisCloudCopyAudience = z.output<
  typeof CatalogPackageAnalysisCloudCopyAudienceSchema
>;
export type CatalogPackageAnalysisCloudCopySubject = z.output<
  typeof CatalogPackageAnalysisCloudCopySubjectSchema
>;
export type CatalogPackageAnalysisShareSource = z.output<
  typeof CatalogPackageAnalysisShareSourceSchema
>;
export type CatalogPackageAnalysisRegisterParams = z.output<
  typeof CatalogPackageAnalysisRegisterParamsSchema
>;
export type CatalogPackageAnalysisRegisterResult = z.output<
  typeof CatalogPackageAnalysisRegisterResultSchema
>;
export type CatalogPackageAnalysisCancelParams = z.output<
  typeof CatalogPackageAnalysisCancelParamsSchema
>;
export type CatalogPackageAnalysisCancelResult = z.output<
  typeof CatalogPackageAnalysisCancelResultSchema
>;
export type CatalogPackageAnalysisBindCloudCopyParams = z.output<
  typeof CatalogPackageAnalysisBindCloudCopyParamsSchema
>;
export type CatalogPackageAnalysisBindCloudCopyResult = z.output<
  typeof CatalogPackageAnalysisBindCloudCopyResultSchema
>;
export type CatalogPackageAnalysisInspectParams = z.output<
  typeof CatalogPackageAnalysisInspectParamsSchema
>;
export type CatalogPackageAnalysisInspectResult = z.output<
  typeof CatalogPackageAnalysisInspectResultSchema
>;
export type CatalogPackageAnalysisPrepareCommitParams = z.output<
  typeof CatalogPackageAnalysisPrepareCommitParamsSchema
>;
export type CatalogPackageAnalysisPrepareCommitResult = z.output<
  typeof CatalogPackageAnalysisPrepareCommitResultSchema
>;
export type CatalogPackageAnalysisReadBlobParams = z.output<
  typeof CatalogPackageAnalysisReadBlobParamsSchema
>;
export type CatalogPackageAnalysisReadBlobResult = z.output<
  typeof CatalogPackageAnalysisReadBlobResultSchema
>;
export type CatalogPackageAnalysisCommitParams = z.output<
  typeof CatalogPackageAnalysisCommitParamsSchema
>;
export type CatalogPackageAnalysisCommitResult = z.output<
  typeof CatalogPackageAnalysisCommitResultSchema
>;
export type CatalogPackageAnalysisConsentFacts = z.output<
  typeof CatalogPackageAnalysisConsentFactsSchema
>;
export type CatalogPackageAnalysisSkillSubject = z.output<
  typeof CatalogPackageAnalysisSkillSubjectSchema
>;
export type CatalogPackageAnalysisSubject = z.output<
  typeof CatalogPackageAnalysisSubjectSchema
>;
export type CatalogPackageAnalysisAnalyzeSubjectParams = z.output<
  typeof CatalogPackageAnalysisAnalyzeSubjectParamsSchema
>;
export type CatalogPackageAnalysisAnalyzeSubjectResult = z.output<
  typeof CatalogPackageAnalysisAnalyzeSubjectResultSchema
>;
