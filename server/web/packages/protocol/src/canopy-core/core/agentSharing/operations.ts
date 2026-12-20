import { z } from 'zod';
import { boundedRecord } from '../../bounded-record';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { CanopyErrorPayloadSchema } from '../../errors';
import { inherentOperationErrorSchema } from '../shared';
import {
  GITHUB_ONLY_PLUGIN_REVISION,
  githubOnlyPluginRevision,
  PortablePluginRevisionSchema,
} from '../catalog/plugin-reads';
import {
  AGENT_SHARE_SCOPES,
  MAX_SHARED_AGENT_BYTES,
  MAX_SHARED_AGENT_ID_LENGTH,
  MAX_SHARED_AGENT_INSTRUCTIONS_BYTES,
  MAX_SHARED_AGENT_NAME_LENGTH,
} from '../../../agents';
import { InstalledItemRefSchema } from '../../../installed-items';
import {
  PIPELINE_PACKAGE_MAX_FILES,
  PIPELINE_PACKAGE_MAX_INVOCATION_DISMISSALS,
} from '../../../pipelines/package';
import { SelectionRefOwnerSchema } from '../../../plugins/selection-ref-owner';
import {
  SHARE_FAILURE_COMMIT_STATES,
  SHARE_FAILURE_KINDS,
  SHARE_FAILURE_MESSAGE_MAX_LENGTH,
  SHARE_FAILURE_REASONS,
  SHARE_FAILURE_STAGES,
} from '../../../sharing';

export const CORE_AGENT_SHARING_GRANTS = {
  read: 'core.agentSharing.read',
  write: 'core.agentSharing.write',
  host: 'core.agentSharing.host',
} as const;

export const CORE_AGENT_SHARING_ERROR_CODES = [
  'core.agentSharing.notFound',
  'core.agentSharing.invalidRequest',
  'core.agentSharing.conflict',
  'core.agentSharing.unauthorized',
  'core.agentSharing.hostUnavailable',
  'core.agentSharing.unavailable',
  // A desktop host step refused by an outage or a missing service (revision 3
  // `operation` host errors); one code per kind and retry, so each presents.
  'core.agentSharing.hostServiceUnavailable',
  'core.agentSharing.hostServiceUnavailableNotRetried',
  'core.agentSharing.hostServiceNotOffered',
] as const;

export type CoreAgentSharingErrorCode =
  (typeof CORE_AGENT_SHARING_ERROR_CODES)[number];

const id = z.string().min(1).max(512);
/** IDs of stored local Agents: unbounded in the legacy store, so read wide. */
const storedAgentId = z.string().min(1).max(16_384);
const shortText = z.string().max(512);
/**
 * Names of stored Agent definitions. The legacy desktop store never bounded a
 * name, so the read contract stays wide enough for any persisted definition
 * (bounded only to keep the wire record finite).
 */
const storedName = z.string().max(16_384);
const text = z.string().max(4_096);
const longText = z.string().max(MAX_SHARED_AGENT_BYTES);
const instructionsString = z
  .string()
  .max(MAX_SHARED_AGENT_INSTRUCTIONS_BYTES * 2);
const isoTimestamp = z.string().min(1).max(128);
const headerValue = z.string().max(8_192);

const MAX_LIST_ITEMS = 2_000;
const MAX_SELECTION_ITEMS = 512;
const MAX_PACKAGE_ITEMS = 1_024;
const MAX_HOST_HTTP_BODY_BYTES = 16 * 1024 * 1024;
const MAX_HOST_HTTP_HEADERS = 32;

const ShareablePluginSourceSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('builtin'), id: shortText }),
  z.strictObject({ type: z.literal('github'), repo: shortText }),
]);

const ShareableCodexPluginSourceSchema = z.strictObject({
  type: z.literal('codex-builtin'),
  id: shortText,
});

export const CoreAgentSharingPluginRefSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('skill'),
    source: ShareablePluginSourceSchema,
    skill_name: shortText,
  }),
  z.strictObject({
    type: z.literal('plugin'),
    marketplace: ShareablePluginSourceSchema,
    plugin_name: shortText,
  }),
  z.strictObject({
    type: z.literal('claude_plugin'),
    marketplace: ShareablePluginSourceSchema,
    plugin_name: shortText,
  }),
  z.strictObject({
    type: z.literal('codex_plugin'),
    marketplace: ShareableCodexPluginSourceSchema,
    plugin_name: shortText,
  }),
]);
export type CoreAgentSharingPluginRef = z.output<
  typeof CoreAgentSharingPluginRefSchema
>;

/**
 * CAN-10044: a GitHub marketplace's plugin may name the commit the sharer's
 * copy was downloaded at. Only the daemon reads this shape (the Cloud reply
 * and its host requests); no operation param or result carries it.
 */
const pinnablePluginRefFields = {
  marketplace: ShareablePluginSourceSchema,
  plugin_name: shortText,
  revision: PortablePluginRevisionSchema,
};

export const CoreAgentSharingPinnedPluginRefSchema = z.discriminatedUnion(
  'type',
  [
    CoreAgentSharingPluginRefSchema.options[0],
    z
      .strictObject({ type: z.literal('plugin'), ...pinnablePluginRefFields })
      .refine(githubOnlyPluginRevision, GITHUB_ONLY_PLUGIN_REVISION),
    z
      .strictObject({
        type: z.literal('claude_plugin'),
        ...pinnablePluginRefFields,
      })
      .refine(githubOnlyPluginRevision, GITHUB_ONLY_PLUGIN_REVISION),
    CoreAgentSharingPluginRefSchema.options[3],
  ],
);
export type CoreAgentSharingPinnedPluginRef = z.output<
  typeof CoreAgentSharingPinnedPluginRefSchema
>;

export const CoreAgentSharingDocumentSchema = z.strictObject({
  version: z.literal(1),
  id: z.string().min(1).max(MAX_SHARED_AGENT_ID_LENGTH),
  name: z.string().min(1).max(MAX_SHARED_AGENT_NAME_LENGTH),
  baseModel: shortText,
  instructions: instructionsString,
  plugins: z.array(CoreAgentSharingPluginRefSchema).max(MAX_SELECTION_ITEMS),
});
export type CoreAgentSharingDocument = z.output<
  typeof CoreAgentSharingDocumentSchema
>;

export const CoreAgentSharingTryItCapabilitySchema = z.strictObject({
  kind: z.enum(['plugin', 'mcp', 'skill']),
  sourceId: shortText,
  catalogId: shortText,
  name: shortText,
});

export const CoreAgentSharingSelectionSkillRefSchema = z.strictObject({
  sourceId: shortText,
  skillName: shortText,
  owner: SelectionRefOwnerSchema.optional(),
});

export const CoreAgentSharingSelectionPluginRefSchema = z.strictObject({
  marketplaceId: shortText,
  pluginName: shortText,
  owner: SelectionRefOwnerSchema.optional(),
});

export const CoreAgentSharingSelectionMcpServerRefSchema = z.strictObject({
  serverId: shortText,
  configId: shortText,
  owner: SelectionRefOwnerSchema.optional(),
});

export const CoreAgentSharingMcpHttpAuthTargetSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('standalone'),
      serverId: shortText,
      configId: shortText,
    }),
    z.strictObject({
      kind: z.literal('plugin'),
      marketplaceId: shortText,
      pluginName: shortText,
      serverName: shortText,
    }),
  ],
);

export const CoreAgentSharingMcpHttpAuthPreferenceSchema = z.strictObject({
  target: CoreAgentSharingMcpHttpAuthTargetSchema,
  handler: z.enum(['canopy', 'provider', 'account']),
});

export const CoreAgentSharingPluginSelectionsSchema = z.strictObject({
  unresolvedCapabilities: z
    .array(CoreAgentSharingTryItCapabilitySchema)
    .max(MAX_SELECTION_ITEMS)
    .optional(),
  collectionIds: z.array(shortText).max(MAX_SELECTION_ITEMS),
  bundleIds: z.array(shortText).max(MAX_SELECTION_ITEMS).optional(),
  skillRefs: z
    .array(CoreAgentSharingSelectionSkillRefSchema)
    .max(MAX_SELECTION_ITEMS),
  pluginRefs: z
    .array(CoreAgentSharingSelectionPluginRefSchema)
    .max(MAX_SELECTION_ITEMS),
  mcpServerRefs: z
    .array(CoreAgentSharingSelectionMcpServerRefSchema)
    .max(MAX_SELECTION_ITEMS)
    .optional(),
  mcpHttpAuthPreferences: z
    .array(CoreAgentSharingMcpHttpAuthPreferenceSchema)
    .max(MAX_SELECTION_ITEMS)
    .optional(),
});
export type CoreAgentSharingPluginSelections = z.output<
  typeof CoreAgentSharingPluginSelectionsSchema
>;

export const CoreAgentSharingLocalDefinitionSchema = z.strictObject({
  id: storedAgentId,
  name: storedName,
  baseModel: shortText,
  instructions: instructionsString,
  pluginSelections: CoreAgentSharingPluginSelectionsSchema,
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
  remoteId: shortText.optional(),
  remoteAccountId: shortText.optional(),
  importedFromRemoteId: shortText.optional(),
  importedContentHash: shortText.optional(),
  contentHash: shortText.optional(),
  remoteContentHash: shortText.optional(),
  publicShareExternalId: shortText.optional(),
  publicShareContentHash: shortText.optional(),
});
export type CoreAgentSharingLocalDefinition = z.output<
  typeof CoreAgentSharingLocalDefinitionSchema
>;

export const CoreAgentShareOwnerSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('system') }),
  z.strictObject({
    type: z.literal('user'),
    id,
    name: shortText.nullable(),
    slug: shortText.nullable().optional(),
  }),
  z.strictObject({
    type: z.literal('team'),
    id,
    name: shortText.nullable(),
    slug: shortText.nullable().optional(),
    organization: z.strictObject({
      id,
      name: shortText.nullable(),
    }),
  }),
  z.strictObject({
    type: z.literal('organization'),
    id,
    name: shortText.nullable(),
    slug: shortText.nullable().optional(),
  }),
]);
export type CoreAgentShareOwner = z.output<typeof CoreAgentShareOwnerSchema>;

export const CoreAgentShareActorSchema = z.strictObject({
  id,
  name: shortText.nullable(),
  email: shortText.nullable(),
});
export type CoreAgentShareActor = z.output<typeof CoreAgentShareActorSchema>;

export const CoreAgentSharingPublicShareInfoSchema = z.strictObject({
  externalId: id,
  pinnedContentHash: shortText,
  upToDate: z.boolean(),
  sharePath: shortText,
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
});
export type CoreAgentSharingPublicShareInfo = z.output<
  typeof CoreAgentSharingPublicShareInfoSchema
>;

export const CoreAgentSharingPublicShareVersionSchema = z.strictObject({
  externalId: id,
  updatedAt: isoTimestamp,
});
export type CoreAgentSharingPublicShareVersion = z.output<
  typeof CoreAgentSharingPublicShareVersionSchema
>;

const AffectedStepSchema = z.strictObject({
  jobId: shortText,
  stepId: shortText,
});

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

export const CoreAgentSharingPackageRefSchema = z.strictObject({
  version: z.literal(1),
  digest: shortText,
});
export type CoreAgentSharingPackageRef = z.output<
  typeof CoreAgentSharingPackageRefSchema
>;

export const CoreAgentSharingPackageEnvironmentRequirementSchema =
  z.strictObject({
    id: shortText,
    kind: z.enum(['connector', 'mcp', 'model', 'command', 'runtime']),
    displayName: shortText,
    required: z.boolean(),
    affectedSteps: z.array(AffectedStepSchema).max(MAX_PACKAGE_ITEMS),
    setupHint: text,
  });

export const CoreAgentSharingPackagePublisherNoteSchema = z.strictObject({
  id: shortText,
  kind: z.literal('not_a_command'),
  label: shortText,
  affectedSteps: z.array(AffectedStepSchema).max(MAX_PACKAGE_ITEMS),
});

export const CoreAgentSharingPackageSummaryResourceSchema = z.strictObject({
  id: shortText,
  displayName: shortText,
  kind: z.enum(PACKAGE_RESOURCE_KINDS),
  sourceLabel: shortText,
  fileCount: z.number().int().min(0),
  totalBytes: z.number().int().min(0),
  affectedSteps: z.array(AffectedStepSchema).max(MAX_PACKAGE_ITEMS),
  executableFiles: z.array(shortText).max(MAX_PACKAGE_ITEMS).optional(),
});

export const CoreAgentSharingPackageSummaryBaseSchema = z.strictObject({
  version: z.literal(1),
  resources: z
    .array(CoreAgentSharingPackageSummaryResourceSchema)
    .max(MAX_PACKAGE_ITEMS),
  environmentRequirements: z
    .array(CoreAgentSharingPackageEnvironmentRequirementSchema)
    .max(MAX_PACKAGE_ITEMS),
  publisherNotes: z
    .array(CoreAgentSharingPackagePublisherNoteSchema)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  totalFiles: z.number().int().min(0),
  totalBytes: z.number().int().min(0),
});

export const CoreAgentSharingPackageSummarySchema =
  CoreAgentSharingPackageSummaryBaseSchema.extend({
    digest: shortText,
  });
export type CoreAgentSharingPackageSummary = z.output<
  typeof CoreAgentSharingPackageSummarySchema
>;

const PackageFileEntrySchema = z.strictObject({
  path: shortText,
  sha256: shortText,
  size: z.number().int().min(0),
  mode: z.enum(['read', 'execute']),
});

const PackageTreeSchema = z.strictObject({
  provider: z.enum(['claude', 'codex']),
  runtimeKind: z.enum([
    'plugin_fragment',
    'standalone_skill',
    'automation_pipeline',
    'pipeline_asset',
  ]),
  rootName: shortText,
  entries: z.array(PackageFileEntrySchema).max(PIPELINE_PACKAGE_MAX_FILES),
});

const PackageInstalledItemRefSchema = z.union([
  InstalledItemRefSchema.options[0],
  InstalledItemRefSchema.options[1],
]);

const PackageResourceSchema = z.strictObject({
  installedItemRef: PackageInstalledItemRefSchema.optional(),
  id: shortText,
  kind: z.enum(PACKAGE_RESOURCE_KINDS),
  displayName: shortText,
  sourceLabel: shortText,
  sourceVisibility: z.enum(['builtin', 'public', 'private', 'local']),
  invocationKeys: z.array(shortText).max(MAX_PACKAGE_ITEMS),
  dependencyResourceIds: z.array(shortText).max(MAX_PACKAGE_ITEMS),
  trees: z.array(PackageTreeSchema).max(MAX_PACKAGE_ITEMS),
  pipelineKey: shortText.optional(),
  pipelineContentHash: shortText.optional(),
  assetId: shortText.optional(),
  installMode: z.enum(['seed', 'replace']).optional(),
  required: z.boolean().optional(),
});

const PackageBindingSchema = z.union([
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

export const CoreAgentSharingPackageManifestV1Schema = z.strictObject({
  version: z.literal(1),
  pipelineContentHash: shortText,
  resources: z.array(PackageResourceSchema).max(MAX_PACKAGE_ITEMS),
  bindings: z.array(PackageBindingSchema).max(MAX_PACKAGE_ITEMS),
  environmentRequirements: z
    .array(CoreAgentSharingPackageEnvironmentRequirementSchema)
    .max(MAX_PACKAGE_ITEMS),
  publisherNotes: z
    .array(CoreAgentSharingPackagePublisherNoteSchema)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  totalFiles: z.number().int().min(0),
  totalBytes: z.number().int().min(0),
});

export const CoreAgentSharingInvocationDismissalSchema = z.strictObject({
  provider: z.enum(['claude', 'codex']),
  token: z.string().min(1).max(256),
});
export type CoreAgentSharingInvocationDismissal = z.output<
  typeof CoreAgentSharingInvocationDismissalSchema
>;

const PackageReferenceDismissalSchema = z.strictObject({
  kind: z.enum(['pipeline_reference', 'child_pipeline_ref']),
  token: shortText,
});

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

const PackageAnalysisBlockerSchema = z.strictObject({
  code: z.enum(PACKAGE_BLOCKER_CODES),
  subject: shortText.optional(),
  origin: z.enum(['direct', 'transitive']).optional(),
  message: text,
  relativePath: shortText.optional(),
  limit: z.enum(['file_size', 'file_count', 'total_size']).optional(),
  errno: shortText.optional(),
  jobId: shortText.optional(),
  stepId: shortText.optional(),
  occurrences: z.array(AffectedStepSchema).max(MAX_PACKAGE_ITEMS),
  dismissal: CoreAgentSharingInvocationDismissalSchema.optional(),
  referenceDismissal: PackageReferenceDismissalSchema.optional(),
});

const PackagePromptSpanSchema = z.strictObject({
  textStart: z.number().int().min(0),
  text: shortText,
});

const PackagePackagedPipelineSchema = z.strictObject({
  key: shortText,
  resourceId: shortText,
  name: shortText,
  pipelineContentHash: shortText,
  source: z.enum(['user', 'project']),
  isActionPipeline: z.boolean(),
  optional: z.boolean(),
  promptSpans: z.array(PackagePromptSpanSchema).max(MAX_PACKAGE_ITEMS),
});

const PackageWithheldFileSchema = z.strictObject({
  pipelineKey: shortText,
  assetId: shortText,
  relativePath: shortText,
  reason: z.enum(WITHHELD_REASONS),
});

const PackageWithheldMemberFileSchema = z.strictObject({
  rootName: shortText,
  relativePath: shortText,
  reason: z.enum(MEMBER_WITHHELD_REASONS),
});

export const CoreAgentSharingPackageAnalysisSummarySchema = z.strictObject({
  analysisId: id,
  state: z.enum(['ready', 'blocked']),
  pipelineContentHash: shortText,
  manifest: CoreAgentSharingPackageManifestV1Schema.optional(),
  package: CoreAgentSharingPackageSummaryBaseSchema.optional(),
  blockers: z.array(PackageAnalysisBlockerSchema).max(MAX_PACKAGE_ITEMS),
  dismissedInvocations: z
    .array(CoreAgentSharingInvocationDismissalSchema)
    .max(PIPELINE_PACKAGE_MAX_INVOCATION_DISMISSALS)
    .optional(),
  dismissedReferences: z
    .array(PackageReferenceDismissalSchema)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  packagedPipelines: z
    .array(PackagePackagedPipelineSchema)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  withheldFiles: z
    .array(PackageWithheldFileSchema)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  withheldMemberFiles: z
    .array(PackageWithheldMemberFileSchema)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  gitIgnoreCheck: z.enum(['checked', 'unavailable']).optional(),
  unpackageableSelectionLabels: z.array(text).max(MAX_PACKAGE_ITEMS).optional(),
  repoLocalScope: z
    .strictObject({
      entryCount: z.number().int().min(0),
      scannedDirectoryCount: z.number().int().min(0),
    })
    .optional(),
  expiresAt: isoTimestamp,
});
export type CoreAgentSharingPackageAnalysisSummary = z.output<
  typeof CoreAgentSharingPackageAnalysisSummarySchema
>;

export const CoreAgentSharingShareFailureSchema = z.strictObject({
  version: z.literal(1),
  kind: z.enum(SHARE_FAILURE_KINDS),
  stage: z.enum(SHARE_FAILURE_STAGES),
  message: z.string().max(SHARE_FAILURE_MESSAGE_MAX_LENGTH),
  commitState: z.enum(SHARE_FAILURE_COMMIT_STATES),
  retryable: z.boolean(),
  httpStatus: z.number().int().min(100).max(599).optional(),
  serverCode: shortText.optional(),
  requestId: shortText.optional(),
  retryAfterMs: z.number().min(0).optional(),
  organizationId: shortText.optional(),
  reason: z.enum(SHARE_FAILURE_REASONS).optional(),
});
export type CoreAgentSharingShareFailure = z.output<
  typeof CoreAgentSharingShareFailureSchema
>;

export const CoreAgentSharingSummarySchema = z.strictObject({
  id,
  name: shortText,
  modelId: shortText,
  baseModel: shortText,
  instructionsPreview: text,
  contentHash: shortText,
  shareScope: z.enum(AGENT_SHARE_SCOPES),
  owner: CoreAgentShareOwnerSchema,
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
  createdBy: CoreAgentShareActorSchema,
  canUpdate: z.boolean(),
  canDelete: z.boolean(),
  publicShare: CoreAgentSharingPublicShareInfoSchema.nullable().optional(),
});
export type CoreAgentSharingSummary = z.output<
  typeof CoreAgentSharingSummarySchema
>;

export const CoreAgentSharingDetailSchema =
  CoreAgentSharingSummarySchema.extend({
    agent: CoreAgentSharingDocumentSchema,
    distributionMode: z.enum(['package', 'definition_only']).optional(),
    package: CoreAgentSharingPackageSummarySchema.optional(),
  });
export type CoreAgentSharingDetail = z.output<
  typeof CoreAgentSharingDetailSchema
>;

/**
 * CAN-10044: a shared Agent as the Cloud serves it to a reader that reads
 * pins (reader version 2). The daemon parses replies with it and hands every
 * caller the unpinned projection.
 */
export const CoreAgentSharingCloudDetailSchema =
  CoreAgentSharingDetailSchema.extend({
    agent: CoreAgentSharingDocumentSchema.extend({
      plugins: z
        .array(CoreAgentSharingPinnedPluginRefSchema)
        .max(MAX_SELECTION_ITEMS),
    }),
  });
export type CoreAgentSharingCloudDetail = z.output<
  typeof CoreAgentSharingCloudDetailSchema
>;

/** CAN-10044: the shared Agent reader version a pin-reading host asks for. */
export const SHARED_AGENT_READER_VERSION = 2;
export const SHARED_AGENT_READER_VERSION_HEADER =
  'X-Shared-Agent-Reader-Version';

/**
 * Minor schema revisions of this module (protocol rule 5). Revision 2 of
 * `core.agentSharing.hostRequests` admits `pinnedPluginRefs`: a host that
 * sends it reads plugin pins in its requests (CAN-10044). Revision 3 admits
 * the `operation` host error kind in `core.agentSharing.hostRequest.respond`
 * (CAN-10577).
 */
export const CORE_AGENT_SHARING_SCHEMA_REVISIONS = {
  'core.agentSharing.hostRequests': 3,
} as const;

/**
 * CAN-10577: the `core.agentSharing.hostRequests` revision from which a
 * daemon accepts `kind: 'operation'` host errors. A host sends `plain` to
 * any older daemon, whose strict `respond` schema would reject the reply.
 */
export const CORE_AGENT_SHARING_OPERATION_HOST_ERROR_REVISION = 3;

// ---- Operation parameter & result schemas ----------------------------------

export const CoreAgentSharingListParamsSchema = z.strictObject({
  limit: z.number().int().min(1).max(200).optional(),
  cursor: z.string().min(1).max(8_192).optional(),
  query: z.string().max(512).optional(),
  createdBy: z.enum(['me', 'anyone']).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreAgentSharingListParams = z.output<
  typeof CoreAgentSharingListParamsSchema
>;

export const CoreAgentSharingListResultSchema = z.strictObject({
  agents: z.array(CoreAgentSharingSummarySchema).max(MAX_LIST_ITEMS),
  nextCursor: z.string().max(8_192).optional(),
});
export type CoreAgentSharingListResult = z.output<
  typeof CoreAgentSharingListResultSchema
>;

export const CoreAgentSharingGetParamsSchema = z.strictObject({
  agentId: id,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreAgentSharingGetParams = z.output<
  typeof CoreAgentSharingGetParamsSchema
>;

export const CoreAgentSharingGetResultSchema = z.strictObject({
  agent: CoreAgentSharingDetailSchema,
});
export type CoreAgentSharingGetResult = z.output<
  typeof CoreAgentSharingGetResultSchema
>;

export const CoreAgentSharingCreateParamsSchema = z.strictObject({
  agent: CoreAgentSharingDocumentSchema,
  shareScope: z.enum(AGENT_SHARE_SCOPES).optional(),
  teamId: id.optional(),
  organizationId: id.optional(),
  capabilityPackage: CoreAgentSharingPackageRefSchema.nullable().optional(),
  committedPackageUploadId: id.optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreAgentSharingCreateParams = z.output<
  typeof CoreAgentSharingCreateParamsSchema
>;

export const CoreAgentSharingShareDetailResultSchema = z.discriminatedUnion(
  'ok',
  [
    z.strictObject({
      ok: z.literal(true),
      value: CoreAgentSharingDetailSchema,
    }),
    z.strictObject({
      ok: z.literal(false),
      failure: CoreAgentSharingShareFailureSchema,
    }),
  ],
);
export type CoreAgentSharingShareDetailResult = z.output<
  typeof CoreAgentSharingShareDetailResultSchema
>;

export const CoreAgentSharingUpdateParamsSchema = z.strictObject({
  agentId: id,
  agent: CoreAgentSharingDocumentSchema,
  expectedContentHash: shortText.optional(),
  shareScope: z.enum(AGENT_SHARE_SCOPES).optional(),
  teamId: id.optional(),
  organizationId: id.optional(),
  capabilityPackage: CoreAgentSharingPackageRefSchema.nullable().optional(),
  committedPackageUploadId: id.optional(),
  revokePublicShare: CoreAgentSharingPublicShareVersionSchema.optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreAgentSharingUpdateParams = z.output<
  typeof CoreAgentSharingUpdateParamsSchema
>;

export const CoreAgentSharingDeleteParamsSchema = z.strictObject({
  agentId: id,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreAgentSharingDeleteParams = z.output<
  typeof CoreAgentSharingDeleteParamsSchema
>;

export const CoreAgentSharingDeleteResultSchema = z.strictObject({
  clearedCount: z.number().int().min(0),
});
export type CoreAgentSharingDeleteResult = z.output<
  typeof CoreAgentSharingDeleteResultSchema
>;

export const CoreAgentSharingPublicSharePublishParamsSchema = z.strictObject({
  agentId: id,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreAgentSharingPublicSharePublishParams = z.output<
  typeof CoreAgentSharingPublicSharePublishParamsSchema
>;

export const CoreAgentSharingPublicSharePublishResultSchema = z.strictObject({
  publicShare: CoreAgentSharingPublicShareInfoSchema,
});
export type CoreAgentSharingPublicSharePublishResult = z.output<
  typeof CoreAgentSharingPublicSharePublishResultSchema
>;

export const CoreAgentSharingPublicShareRevokeParamsSchema = z.strictObject({
  agentId: id,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreAgentSharingPublicShareRevokeParams = z.output<
  typeof CoreAgentSharingPublicShareRevokeParamsSchema
>;

export const CoreAgentSharingPublicShareRevokeResultSchema = z.strictObject({
  revoked: z.literal(true),
});
export type CoreAgentSharingPublicShareRevokeResult = z.output<
  typeof CoreAgentSharingPublicShareRevokeResultSchema
>;

export const CoreAgentSharingImportParamsSchema = z.strictObject({
  agentId: id,
  installMissing: z.boolean().optional(),
  reviewedAgent: CoreAgentSharingDetailSchema.optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreAgentSharingImportParams = z.output<
  typeof CoreAgentSharingImportParamsSchema
>;

export const CoreAgentSharingImportResultSchema = z.strictObject({
  agent: CoreAgentSharingLocalDefinitionSchema,
  requestedId: shortText,
  finalId: shortText,
  idChanged: z.boolean(),
});
export type CoreAgentSharingImportResult = z.output<
  typeof CoreAgentSharingImportResultSchema
>;

export const CoreAgentSharingRemovedProvenanceSchema = z.strictObject({
  id,
  importedFromRemoteId: shortText.optional(),
  publicShareExternalId: shortText.optional(),
});
export type CoreAgentSharingRemovedProvenance = z.output<
  typeof CoreAgentSharingRemovedProvenanceSchema
>;

export const CoreAgentSharingOrganizationCopyImportParamsSchema =
  z.strictObject({
    detail: CoreAgentSharingDetailSchema,
    _meta: CanopyRequestMetadataSchema.optional(),
  });
export type CoreAgentSharingOrganizationCopyImportParams = z.output<
  typeof CoreAgentSharingOrganizationCopyImportParamsSchema
>;

export const CoreAgentSharingOrganizationCopyUpdateParamsSchema =
  z.strictObject({
    agentId: id,
    detail: CoreAgentSharingDetailSchema,
    _meta: CanopyRequestMetadataSchema.optional(),
  });
export type CoreAgentSharingOrganizationCopyUpdateParams = z.output<
  typeof CoreAgentSharingOrganizationCopyUpdateParamsSchema
>;

export const CoreAgentSharingOrganizationCopyUpdateResultSchema =
  z.strictObject({
    updated: z.boolean(),
    agent: CoreAgentSharingLocalDefinitionSchema.nullable(),
  });
export type CoreAgentSharingOrganizationCopyUpdateResult = z.output<
  typeof CoreAgentSharingOrganizationCopyUpdateResultSchema
>;

export const CoreAgentSharingOrganizationCopyRemoveParamsSchema =
  z.strictObject({
    agentId: id,
    _meta: CanopyRequestMetadataSchema.optional(),
  });
export type CoreAgentSharingOrganizationCopyRemoveParams = z.output<
  typeof CoreAgentSharingOrganizationCopyRemoveParamsSchema
>;

export const CoreAgentSharingOrganizationCopyRemoveResultSchema =
  z.strictObject({
    removed: z.boolean(),
    removedProvenance: CoreAgentSharingRemovedProvenanceSchema.optional(),
  });
export type CoreAgentSharingOrganizationCopyRemoveResult = z.output<
  typeof CoreAgentSharingOrganizationCopyRemoveResultSchema
>;

export const CoreAgentSharingPackageFinalizeImportParamsSchema = z.strictObject(
  {
    importToken: id,
    installedSkillNames: z.array(shortText).max(MAX_SELECTION_ITEMS),
    _meta: CanopyRequestMetadataSchema.optional(),
  },
);
export type CoreAgentSharingPackageFinalizeImportParams = z.output<
  typeof CoreAgentSharingPackageFinalizeImportParamsSchema
>;

export const CoreAgentSharingPackageFinalizeImportResultSchema = z.strictObject(
  {
    contentHash: shortText,
  },
);
export type CoreAgentSharingPackageFinalizeImportResult = z.output<
  typeof CoreAgentSharingPackageFinalizeImportResultSchema
>;

export const CoreAgentSharingPackageRollbackImportParamsSchema = z.strictObject(
  {
    importToken: id,
    _meta: CanopyRequestMetadataSchema.optional(),
  },
);
export type CoreAgentSharingPackageRollbackImportParams = z.output<
  typeof CoreAgentSharingPackageRollbackImportParamsSchema
>;

export const CoreAgentSharingPackageRollbackImportResultSchema = z.strictObject(
  {
    rolledBack: z.boolean(),
  },
);
export type CoreAgentSharingPackageRollbackImportResult = z.output<
  typeof CoreAgentSharingPackageRollbackImportResultSchema
>;

export const CoreAgentSharingPackageAnalyzeParamsSchema = z.strictObject({
  agentModelId: id,
  dismissedInvocations: z
    .array(CoreAgentSharingInvocationDismissalSchema)
    .max(PIPELINE_PACKAGE_MAX_INVOCATION_DISMISSALS)
    .optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreAgentSharingPackageAnalyzeParams = z.output<
  typeof CoreAgentSharingPackageAnalyzeParamsSchema
>;

export const CoreAgentSharingPackageAnalyzeResultSchema = z.strictObject({
  summary: CoreAgentSharingPackageAnalysisSummarySchema,
});
export type CoreAgentSharingPackageAnalyzeResult = z.output<
  typeof CoreAgentSharingPackageAnalyzeResultSchema
>;

export const CoreAgentSharingPackageCancelAnalysisParamsSchema = z.strictObject(
  {
    analysisId: id,
    _meta: CanopyRequestMetadataSchema.optional(),
  },
);
export type CoreAgentSharingPackageCancelAnalysisParams = z.output<
  typeof CoreAgentSharingPackageCancelAnalysisParamsSchema
>;

export const CoreAgentSharingPackageCancelAnalysisResultSchema = z.strictObject(
  {
    cancelled: z.boolean(),
  },
);
export type CoreAgentSharingPackageCancelAnalysisResult = z.output<
  typeof CoreAgentSharingPackageCancelAnalysisResultSchema
>;

export const CoreAgentSharingPackageCommitParamsSchema = z.strictObject({
  analysisId: id,
  selectedOptionalResourceIds: z
    .array(shortText)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreAgentSharingPackageCommitParams = z.output<
  typeof CoreAgentSharingPackageCommitParamsSchema
>;

export const CoreAgentSharingPackageCommitValueSchema = z.strictObject({
  capabilityPackage: CoreAgentSharingPackageRefSchema,
  committedPackageUploadId: id,
});
export type CoreAgentSharingPackageCommitValue = z.output<
  typeof CoreAgentSharingPackageCommitValueSchema
>;

export const CoreAgentSharingPackageCommitResultSchema = z.discriminatedUnion(
  'ok',
  [
    z.strictObject({
      ok: z.literal(true),
      value: CoreAgentSharingPackageCommitValueSchema,
    }),
    z.strictObject({
      ok: z.literal(false),
      failure: CoreAgentSharingShareFailureSchema,
    }),
  ],
);
export type CoreAgentSharingPackageCommitResult = z.output<
  typeof CoreAgentSharingPackageCommitResultSchema
>;

// ---- Host-request reverse callback schemas (auth/safeStorage/OS stay in Electron) ----

export const CoreAgentSharingSerializedHostErrorSchema = z.strictObject({
  /**
   * Revision 3 (CAN-10577): `operation` is a typed host refusal, an outage
   * (`unavailable`) or a missing service (`capability_unavailable`), with
   * `operationKind` and `retry`. Sent only to a daemon that advertises it.
   */
  kind: z.enum(['cloud', 'share', 'resource_refusal', 'plain', 'operation']),
  message: text,
  operationKind: z.enum(['unavailable', 'capability_unavailable']).optional(),
  retry: z.enum(['never', 'same_request']).optional(),
  cloudCode: z
    .enum([
      'cloud-not-configured',
      'missing-api-key',
      'network-error',
      'http-error',
      'invalid-response',
      'unsupported-capability',
    ])
    .optional(),
  status: z.number().int().min(100).max(599).optional(),
  serverCode: shortText.optional(),
  serverReason: shortText.optional(),
  requestId: shortText.optional(),
  retryAfterMs: z.number().min(0).optional(),
  isValidatedServerError: z.boolean().optional(),
  failedRead: z.boolean().optional(),
  requiredPackageVersion: z.number().int().min(1).max(100).optional(),
  shareKind: z.enum(SHARE_FAILURE_KINDS).optional(),
  shareStage: z.enum(SHARE_FAILURE_STAGES).optional(),
  writeSent: z.boolean().optional(),
});
export type CoreAgentSharingSerializedHostError = z.output<
  typeof CoreAgentSharingSerializedHostErrorSchema
>;

const HostHttpHeadersSchema = boundedRecord(
  z.record(z.string().min(1).max(128), headerValue),
  MAX_HOST_HTTP_HEADERS,
);

export const CoreAgentSharingHostRequestPayloadSchema = z.discriminatedUnion(
  'action',
  [
    z.strictObject({
      action: z.literal('cloud.assertCapability'),
      capability: z.literal('agents-crud-v1'),
    }),
    z.strictObject({
      action: z.literal('cloud.http'),
      method: z.enum(['GET', 'POST', 'PUT', 'DELETE']),
      path: z
        .string()
        .min(1)
        .max(2_048)
        .refine(
          (value) =>
            value.startsWith('/api/v1/') &&
            !value.includes('..') &&
            !value.includes('\\') &&
            !value.includes('//') &&
            !value.includes('@') &&
            !/[\r\n\0]/.test(value) &&
            !/%(?:2e|2f|5c|00)/i.test(value),
          'Cloud path must be a canonical relative /api/v1/ path.',
        ),
      headers: HostHttpHeadersSchema.optional(),
      bodyJson: z.string().max(MAX_HOST_HTTP_BODY_BYTES).optional(),
      expect: z.enum(['json', 'no-content']),
    }),
    z.strictObject({
      action: z.literal('context.listLanes'),
      limit: z.number().int().min(1).max(200).optional(),
      cursor: z.string().min(1).max(8_192).optional(),
      query: z.string().max(512).optional(),
      createdBy: z.enum(['me', 'anyone']).optional(),
    }),
    z.strictObject({
      action: z.literal('context.getState'),
    }),
    z.strictObject({
      action: z.literal('context.assertSnapshot'),
      snapshot: text,
    }),
    z.strictObject({
      action: z.literal('context.assertOwner'),
      owner: CoreAgentShareOwnerSchema,
    }),
    z.strictObject({
      action: z.literal('context.assertStoredAgent'),
      localId: storedAgentId,
      remoteId: id.optional(),
    }),
    z.strictObject({
      action: z.literal('context.assertBaseModel'),
      baseModel: shortText,
    }),
    z.strictObject({
      action: z.literal('context.assertShareDestination'),
      shareScope: z.enum(AGENT_SHARE_SCOPES).optional(),
      teamId: id.optional(),
      organizationId: id.optional(),
    }),
    z.strictObject({
      action: z.literal('context.assertShareOrigin'),
      localId: storedAgentId,
      destinationOwner: CoreAgentShareOwnerSchema.nullable(),
    }),
    z.strictObject({
      action: z.literal('context.assertOwnerDestination'),
      sourceOwner: CoreAgentShareOwnerSchema,
      destinationOwner: CoreAgentShareOwnerSchema.nullable(),
    }),
    z.strictObject({
      action: z.literal('context.recordInstall'),
      detail: CoreAgentSharingDetailSchema,
      localId: storedAgentId,
    }),
    z.strictObject({
      action: z.literal('plugins.resolveRefs'),
      // Pinned only for a host that subscribed with `pinnedPluginRefs`.
      refs: z
        .array(CoreAgentSharingPinnedPluginRefSchema)
        .max(MAX_SELECTION_ITEMS),
      baseModel: shortText,
      installMissing: z.boolean(),
      forImport: z.boolean().optional(),
      /** Revision 2: return the reviewed commit of each matched plugin. */
      pinRevisions: z.literal(true).optional(),
    }),
    z.strictObject({
      action: z.literal('plugins.mapPortable'),
      pluginSelections: CoreAgentSharingPluginSelectionsSchema,
    }),
    z.strictObject({
      action: z.literal('plugins.resolvePackageMcpRefs'),
      packageSummary: CoreAgentSharingPackageSummarySchema,
    }),
    z.strictObject({
      action: z.literal('package.analyze'),
      rawContent: longText,
      scopeKey: shortText,
      selections: CoreAgentSharingPluginSelectionsSchema,
      promptTexts: z.array(instructionsString).max(16),
      dismissedInvocations: z
        .array(CoreAgentSharingInvocationDismissalSchema)
        .max(PIPELINE_PACKAGE_MAX_INVOCATION_DISMISSALS)
        .optional(),
    }),
    z.strictObject({
      action: z.literal('package.cancel'),
      analysisId: id,
    }),
    z.strictObject({
      action: z.literal('package.commit'),
      analysisId: id,
      selectedOptionalResourceIds: z
        .array(shortText)
        .max(MAX_PACKAGE_ITEMS)
        .optional(),
    }),
    z.strictObject({
      action: z.literal('package.install'),
      importToken: id,
      ownerLocalId: id,
      originExternalId: id,
      packageRef: CoreAgentSharingPackageRefSchema,
      downloadJson: z.string().max(MAX_HOST_HTTP_BODY_BYTES),
    }),
    z.strictObject({
      action: z.literal('subscriptions.recordSharedInstall'),
      remoteId: id,
      contentHash: shortText,
      localId: storedAgentId,
    }),
  ],
);
export type CoreAgentSharingHostRequestPayload = z.output<
  typeof CoreAgentSharingHostRequestPayloadSchema
>;

export const CoreAgentSharingHostRequestSchema = z.strictObject({
  requestId: id,
  payload: CoreAgentSharingHostRequestPayloadSchema,
});
export type CoreAgentSharingHostRequest = z.output<
  typeof CoreAgentSharingHostRequestSchema
>;

export const CoreAgentSharingHostRequestWithdrawalSchema = z.strictObject({
  requestId: id,
  withdrawn: z.literal(true),
  reason: z.enum(['cancelled', 'timeout', 'disconnected']),
});
export type CoreAgentSharingHostRequestWithdrawal = z.output<
  typeof CoreAgentSharingHostRequestWithdrawalSchema
>;

export const CoreAgentSharingHostRequestsItemSchema = z.union([
  CoreAgentSharingHostRequestSchema,
  CoreAgentSharingHostRequestWithdrawalSchema,
]);
export type CoreAgentSharingHostRequestsItem = z.output<
  typeof CoreAgentSharingHostRequestsItemSchema
>;

export function isCoreAgentSharingHostRequestWithdrawal(
  item: CoreAgentSharingHostRequestsItem,
): item is CoreAgentSharingHostRequestWithdrawal {
  return 'withdrawn' in item;
}

export const CoreAgentSharingHostRequestsParamsSchema = z.strictObject({
  cursor: z.null().optional(),
  /**
   * Revision 2 (CAN-10044): this host reads plugin pins in its requests.
   * Sent only to a daemon that advertises revision 2.
   */
  pinnedPluginRefs: z.literal(true).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreAgentSharingHostRequestsParams = z.output<
  typeof CoreAgentSharingHostRequestsParamsSchema
>;

export const CoreAgentSharingHostRequestsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: z.null(),
});

export const CoreAgentSharingHostResponsePayloadSchema = z.discriminatedUnion(
  'ok',
  [
    z.strictObject({
      ok: z.literal(true),
      valueJson: z.string().max(MAX_HOST_HTTP_BODY_BYTES).optional(),
    }),
    z.strictObject({
      ok: z.literal(false),
      error: CoreAgentSharingSerializedHostErrorSchema,
    }),
  ],
);
export type CoreAgentSharingHostResponsePayload = z.output<
  typeof CoreAgentSharingHostResponsePayloadSchema
>;

export const CoreAgentSharingHostRequestRespondParamsSchema = z.strictObject({
  requestId: id,
  response: CoreAgentSharingHostResponsePayloadSchema,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreAgentSharingHostRequestRespondParams = z.output<
  typeof CoreAgentSharingHostRequestRespondParamsSchema
>;

export const CoreAgentSharingHostRequestRespondResultSchema = z.strictObject({
  requestId: id,
  outcome: z.enum(['applied', 'already_settled']),
});
export type CoreAgentSharingHostRequestRespondResult = z.output<
  typeof CoreAgentSharingHostRequestRespondResultSchema
>;

export const CoreAgentSharingHostContextStateSchema = z.strictObject({
  enabled: z.boolean(),
  snapshot: z.string().optional(),
  accountId: z.string().optional(),
  cloudDisplayName: z.string().max(128).optional(),
});

export const CoreAgentSharingHostResolveRefsResultSchema = z.strictObject({
  selections: CoreAgentSharingPluginSelectionsSchema,
  matchedRefs: z.array(z.string()),
  unmatchedRefs: z.array(z.string()),
  /**
   * Only when asked with `pinRevisions`: each matched plugin's reviewed
   * commit, by its ref key (CAN-10044).
   */
  revisions: boundedRecord(
    z.record(z.string().max(1_024), z.string().regex(/^[0-9a-f]{40}$/)),
    MAX_SELECTION_ITEMS,
  ).optional(),
});

export const CoreAgentSharingHostMapPortableResultSchema = z.strictObject({
  refs: z.array(CoreAgentSharingPluginRefSchema),
  unresolved: z.array(z.string()),
});

export const CoreAgentSharingHostPackageMcpRefsResultSchema = z.strictObject({
  mcpServerRefs: z.array(CoreAgentSharingSelectionMcpServerRefSchema),
});

export const CoreAgentSharingHostPackageInstallResultSchema = z.strictObject({
  installedSkillNames: z.array(z.string()),
});

export const CoreAgentSharingHostNullableOwnerSchema = z.strictObject({
  owner: CoreAgentShareOwnerSchema.nullable(),
});

export const CoreAgentSharingCloudPublishPublicShareResponseSchema =
  z.strictObject({
    publicShare: CoreAgentSharingPublicShareInfoSchema,
  });

// ---- Error & stream end schemas --------------------------------------------

export const CoreAgentSharingErrorSchema = inherentOperationErrorSchema(
  CORE_AGENT_SHARING_ERROR_CODES,
);

export const CoreAgentSharingWriteErrorSchema = CanopyErrorPayloadSchema.extend(
  {
    code: z.enum(CORE_AGENT_SHARING_ERROR_CODES).optional(),
  },
);

export const CoreAgentSharingHostRequestsEndSchema =
  CanopyStreamEndSchema.extend({
    error: CoreAgentSharingErrorSchema.nullable(),
  });
export type CoreAgentSharingHostRequestsEnd = z.output<
  typeof CoreAgentSharingHostRequestsEndSchema
>;

// ---- Operation registries --------------------------------------------------

const BASE = {
  plane: 'core',
  domain: 'agentSharing',
  version: 1,
  placement: 'core-only',
} as const;

export const CORE_AGENT_SHARING_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.agentSharing.list': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.read],
      params: CoreAgentSharingListParamsSchema,
      result: CoreAgentSharingListResultSchema,
      error: CoreAgentSharingErrorSchema,
    }),
    'core.agentSharing.get': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.read],
      params: CoreAgentSharingGetParamsSchema,
      result: CoreAgentSharingGetResultSchema,
      error: CoreAgentSharingErrorSchema,
    }),
  },
);

export const CORE_AGENT_SHARING_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.agentSharing.create': defineCanopyInstruction({
      ...BASE,
      idempotency: 'none',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.write],
      params: CoreAgentSharingCreateParamsSchema,
      result: CoreAgentSharingShareDetailResultSchema,
      error: CoreAgentSharingWriteErrorSchema,
    }),
    'core.agentSharing.update': defineCanopyInstruction({
      ...BASE,
      idempotency: 'none',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.write],
      params: CoreAgentSharingUpdateParamsSchema,
      result: CoreAgentSharingShareDetailResultSchema,
      error: CoreAgentSharingWriteErrorSchema,
    }),
    'core.agentSharing.delete': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.write],
      params: CoreAgentSharingDeleteParamsSchema,
      result: CoreAgentSharingDeleteResultSchema,
      error: CoreAgentSharingErrorSchema,
    }),
    'core.agentSharing.publicShare.publish': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.write],
      params: CoreAgentSharingPublicSharePublishParamsSchema,
      result: CoreAgentSharingPublicSharePublishResultSchema,
      error: CoreAgentSharingErrorSchema,
    }),
    'core.agentSharing.publicShare.revoke': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.write],
      params: CoreAgentSharingPublicShareRevokeParamsSchema,
      result: CoreAgentSharingPublicShareRevokeResultSchema,
      error: CoreAgentSharingErrorSchema,
    }),
    'core.agentSharing.import': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.write],
      params: CoreAgentSharingImportParamsSchema,
      result: CoreAgentSharingImportResultSchema,
      error: CoreAgentSharingErrorSchema,
    }),
    'core.agentSharing.organizationCopy.import': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.write],
      params: CoreAgentSharingOrganizationCopyImportParamsSchema,
      result: CoreAgentSharingImportResultSchema,
      error: CoreAgentSharingErrorSchema,
    }),
    'core.agentSharing.organizationCopy.update': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.write],
      params: CoreAgentSharingOrganizationCopyUpdateParamsSchema,
      result: CoreAgentSharingOrganizationCopyUpdateResultSchema,
      error: CoreAgentSharingErrorSchema,
    }),
    'core.agentSharing.organizationCopy.remove': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.write],
      params: CoreAgentSharingOrganizationCopyRemoveParamsSchema,
      result: CoreAgentSharingOrganizationCopyRemoveResultSchema,
      error: CoreAgentSharingErrorSchema,
    }),
    'core.agentSharing.package.analyze': defineCanopyInstruction({
      ...BASE,
      idempotency: 'none',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.write],
      params: CoreAgentSharingPackageAnalyzeParamsSchema,
      result: CoreAgentSharingPackageAnalyzeResultSchema,
      error: CoreAgentSharingWriteErrorSchema,
    }),
    'core.agentSharing.package.cancelAnalysis': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.write],
      params: CoreAgentSharingPackageCancelAnalysisParamsSchema,
      result: CoreAgentSharingPackageCancelAnalysisResultSchema,
      error: CoreAgentSharingErrorSchema,
    }),
    'core.agentSharing.package.commit': defineCanopyInstruction({
      ...BASE,
      idempotency: 'none',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.write],
      params: CoreAgentSharingPackageCommitParamsSchema,
      result: CoreAgentSharingPackageCommitResultSchema,
      error: CoreAgentSharingWriteErrorSchema,
    }),
    'core.agentSharing.package.finalizeImport': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.host],
      params: CoreAgentSharingPackageFinalizeImportParamsSchema,
      result: CoreAgentSharingPackageFinalizeImportResultSchema,
      error: CoreAgentSharingErrorSchema,
    }),
    'core.agentSharing.package.rollbackImport': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.host],
      params: CoreAgentSharingPackageRollbackImportParamsSchema,
      result: CoreAgentSharingPackageRollbackImportResultSchema,
      error: CoreAgentSharingErrorSchema,
    }),
    'core.agentSharing.hostRequest.respond': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.host],
      params: CoreAgentSharingHostRequestRespondParamsSchema,
      result: CoreAgentSharingHostRequestRespondResultSchema,
      error: CoreAgentSharingErrorSchema,
    }),
  });

export const CORE_AGENT_SHARING_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.agentSharing.hostRequests': defineCanopyStream({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_SHARING_GRANTS.host],
      params: CoreAgentSharingHostRequestsParamsSchema,
      openResult: CoreAgentSharingHostRequestsOpenResultSchema,
      item: CoreAgentSharingHostRequestsItemSchema,
      end: CoreAgentSharingHostRequestsEndSchema,
      error: CoreAgentSharingErrorSchema,
    }),
  },
);
