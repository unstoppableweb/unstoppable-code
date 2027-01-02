import { z } from 'zod';

import {
  CanopyErrorPayloadSchema,
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
  inherentOperationErrorSchema,
} from '../shared';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  AGENT_SHARE_SCOPES,
  MAX_SHARED_AGENT_INSTRUCTIONS_BYTES,
} from '../../../agents';
import { SelectionRefOwnerSchema } from '../../../plugins/selection-ref-owner';
import {
  CORE_AGENT_SHARING_ERROR_CODES,
  CoreAgentCheckedContextSchema,
} from '../agentSharing/operations';

export const CORE_AGENT_DEFINITIONS_GRANTS = {
  read: 'core.agentDefinitions.read',
  write: 'core.agentDefinitions.write',
} as const;

export const CORE_AGENT_DEFINITIONS_ERROR_CODES = [
  'core.agentDefinitions.notFound',
  'core.agentDefinitions.duplicateName',
  'core.agentDefinitions.invalidDefinition',
  'core.agentDefinitions.conflict',
  'core.agentDefinitions.unavailable',
] as const;

export type CoreAgentDefinitionsErrorCode =
  (typeof CORE_AGENT_DEFINITIONS_ERROR_CODES)[number];

const id = z.string().min(1).max(512);
const text = z.string().max(4_096);
const shortText = z.string().max(512);
const hashString = z.string().min(1).max(512);
const instructionsString = z
  .string()
  .max(MAX_SHARED_AGENT_INSTRUCTIONS_BYTES * 2);

const MAX_LIST_ITEMS = 2_000;
const MAX_SELECTION_ITEMS = 512;
const MAX_PACKAGE_ITEMS = 1_024;

export const CoreAgentTryItCapabilitySchema = z.strictObject({
  kind: z.enum(['plugin', 'mcp', 'skill']),
  sourceId: shortText,
  catalogId: shortText,
  name: shortText,
});

export const CoreAgentSelectionSkillRefSchema = z.strictObject({
  sourceId: shortText,
  skillName: shortText,
  owner: SelectionRefOwnerSchema.optional(),
});

export const CoreAgentSelectionPluginRefSchema = z.strictObject({
  marketplaceId: shortText,
  pluginName: shortText,
  owner: SelectionRefOwnerSchema.optional(),
});

export const CoreAgentSelectionMcpServerRefSchema = z.strictObject({
  serverId: shortText,
  configId: shortText,
  owner: SelectionRefOwnerSchema.optional(),
});

export const CoreAgentMcpHttpAuthTargetSchema = z.discriminatedUnion('kind', [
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
]);

export const CoreAgentMcpHttpAuthPreferenceSchema = z.strictObject({
  target: CoreAgentMcpHttpAuthTargetSchema,
  handler: z.enum(['canopy', 'provider', 'account']),
});

export const CoreAgentPluginSelectionsSchema = z.strictObject({
  unresolvedCapabilities: z
    .array(CoreAgentTryItCapabilitySchema)
    .max(MAX_SELECTION_ITEMS)
    .optional(),
  collectionIds: z.array(shortText).max(MAX_SELECTION_ITEMS),
  bundleIds: z.array(shortText).max(MAX_SELECTION_ITEMS).optional(),
  skillRefs: z.array(CoreAgentSelectionSkillRefSchema).max(MAX_SELECTION_ITEMS),
  pluginRefs: z
    .array(CoreAgentSelectionPluginRefSchema)
    .max(MAX_SELECTION_ITEMS),
  mcpServerRefs: z
    .array(CoreAgentSelectionMcpServerRefSchema)
    .max(MAX_SELECTION_ITEMS)
    .optional(),
  mcpHttpAuthPreferences: z
    .array(CoreAgentMcpHttpAuthPreferenceSchema)
    .max(MAX_SELECTION_ITEMS)
    .optional(),
});
export type CoreAgentPluginSelections = z.output<
  typeof CoreAgentPluginSelectionsSchema
>;

export const CoreAgentDefinitionSchema = z.strictObject({
  id,
  name: shortText,
  baseModel: shortText,
  instructions: instructionsString,
  pluginSelections: CoreAgentPluginSelectionsSchema,
  createdAt: shortText,
  updatedAt: shortText,
  remoteId: shortText.optional(),
  remoteAccountId: shortText.optional(),
  importedFromRemoteId: shortText.optional(),
  importedContentHash: shortText.optional(),
  contentHash: shortText.optional(),
  remoteContentHash: shortText.optional(),
  publicShareExternalId: shortText.optional(),
  publicShareContentHash: shortText.optional(),
});
export type CoreAgentDefinition = z.output<typeof CoreAgentDefinitionSchema>;

const ShareablePluginSourceSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('builtin'), id: shortText }),
  z.strictObject({ type: z.literal('github'), repo: shortText }),
]);

const ShareableCodexPluginSourceSchema = z.strictObject({
  type: z.literal('codex-builtin'),
  id: shortText,
});

export const CoreAgentShareablePluginRefSchema = z.discriminatedUnion('type', [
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

export const CoreAgentSharedDocumentSchema = z.strictObject({
  version: z.literal(1),
  id: shortText,
  name: shortText,
  baseModel: shortText,
  instructions: instructionsString,
  plugins: z.array(CoreAgentShareablePluginRefSchema).max(MAX_SELECTION_ITEMS),
});
export type CoreAgentSharedDocument = z.output<
  typeof CoreAgentSharedDocumentSchema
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

export const CoreAgentPackageEnvironmentRequirementSchema = z.strictObject({
  id: shortText,
  kind: z.enum(['connector', 'mcp', 'model', 'command', 'runtime']),
  displayName: shortText,
  required: z.boolean(),
  affectedSteps: z.array(AffectedStepSchema).max(MAX_PACKAGE_ITEMS),
  setupHint: text,
});
export type CoreAgentPackageEnvironmentRequirement = z.output<
  typeof CoreAgentPackageEnvironmentRequirementSchema
>;

export const CoreAgentPackageRequirementAvailabilitySchema = z.strictObject({
  id: shortText,
  status: z.enum(['available', 'missing', 'unknown']),
  detail: text.optional(),
});
export type CoreAgentPackageRequirementAvailability = z.output<
  typeof CoreAgentPackageRequirementAvailabilitySchema
>;

export const CoreAgentPackageEvaluatedRequirementSchema =
  CoreAgentPackageEnvironmentRequirementSchema.extend({
    status: z.enum(['available', 'missing', 'unknown']),
    detail: text.optional(),
  });
export type CoreAgentPackageEvaluatedRequirement = z.output<
  typeof CoreAgentPackageEvaluatedRequirementSchema
>;

export const CoreAgentPackagePublisherNoteSchema = z.strictObject({
  id: shortText,
  kind: z.literal('not_a_command'),
  label: text,
  affectedSteps: z.array(AffectedStepSchema).max(MAX_PACKAGE_ITEMS),
});

export const CoreAgentPackageSummaryResourceSchema = z.strictObject({
  id: shortText,
  displayName: shortText,
  kind: z.enum(PACKAGE_RESOURCE_KINDS),
  sourceLabel: shortText,
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  affectedSteps: z.array(AffectedStepSchema).max(MAX_PACKAGE_ITEMS),
  executableFiles: z.array(shortText).max(MAX_PACKAGE_ITEMS).optional(),
});

export const CoreAgentPackageSummarySchema = z.strictObject({
  digest: shortText,
  version: z.literal(1),
  resources: z
    .array(CoreAgentPackageSummaryResourceSchema)
    .max(MAX_PACKAGE_ITEMS),
  environmentRequirements: z
    .array(CoreAgentPackageEnvironmentRequirementSchema)
    .max(MAX_PACKAGE_ITEMS),
  publisherNotes: z
    .array(CoreAgentPackagePublisherNoteSchema)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  totalFiles: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
});
export type CoreAgentPackageSummary = z.output<
  typeof CoreAgentPackageSummarySchema
>;

export const CoreAgentPackageIncludedResourceSchema = z.strictObject({
  id: shortText,
  displayName: shortText,
  kind: z.enum(PACKAGE_RESOURCE_KINDS),
  executableFiles: z.array(shortText).max(MAX_PACKAGE_ITEMS).optional(),
});

export const CoreAgentPackageReadinessSchema = z.strictObject({
  status: z.enum(['ready', 'setup_required', 'invalid']),
  distributionMode: z.enum(['package', 'definition_only']).optional(),
  requirements: z
    .array(CoreAgentPackageEvaluatedRequirementSchema)
    .max(MAX_PACKAGE_ITEMS),
  publisherNotes: z
    .array(CoreAgentPackagePublisherNoteSchema)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
  includedResources: z
    .array(CoreAgentPackageIncludedResourceSchema)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
});
export type CoreAgentPackageReadiness = z.output<
  typeof CoreAgentPackageReadinessSchema
>;

const ResourceOwnerSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('system') }),
  z.strictObject({
    type: z.literal('user'),
    id: shortText,
    name: shortText.nullable(),
    slug: shortText.nullable().optional(),
  }),
  z.strictObject({
    type: z.literal('team'),
    id: shortText,
    name: shortText.nullable(),
    slug: shortText.nullable().optional(),
    organization: z.strictObject({
      id: shortText,
      name: shortText.nullable(),
    }),
  }),
  z.strictObject({
    type: z.literal('organization'),
    id: shortText,
    name: shortText.nullable(),
    slug: shortText.nullable().optional(),
  }),
]);

const SharedAgentActorSchema = z.strictObject({
  id: shortText,
  name: shortText.nullable(),
  email: shortText.nullable(),
});

const SharedAgentPublicShareInfoSchema = z.strictObject({
  externalId: shortText,
  pinnedContentHash: shortText,
  upToDate: z.boolean(),
  sharePath: shortText,
  createdAt: shortText,
  updatedAt: shortText,
});

export const CoreAgentSharedDetailSchema = z.strictObject({
  id: shortText,
  name: shortText,
  modelId: shortText,
  baseModel: shortText,
  instructionsPreview: text,
  contentHash: shortText,
  shareScope: z.enum(AGENT_SHARE_SCOPES),
  owner: ResourceOwnerSchema,
  createdAt: shortText,
  updatedAt: shortText,
  createdBy: SharedAgentActorSchema,
  canUpdate: z.boolean(),
  canDelete: z.boolean(),
  publicShare: SharedAgentPublicShareInfoSchema.nullable().optional(),
  agent: CoreAgentSharedDocumentSchema,
  distributionMode: z.enum(['package', 'definition_only']).optional(),
  package: CoreAgentPackageSummarySchema.optional(),
});
export type CoreAgentSharedDetail = z.output<
  typeof CoreAgentSharedDetailSchema
>;

export const CoreAgentDefinitionsListParamsSchema = z.strictObject({
  resourceContextEnabled: z.boolean().optional(),
});
export type CoreAgentDefinitionsListParams = z.output<
  typeof CoreAgentDefinitionsListParamsSchema
>;

export const CoreAgentDefinitionsListResultSchema = z.strictObject({
  agents: z.array(CoreAgentDefinitionSchema).max(MAX_LIST_ITEMS),
});
export type CoreAgentDefinitionsListResult = z.output<
  typeof CoreAgentDefinitionsListResultSchema
>;

export const CoreAgentDefinitionsGetParamsSchema = z.strictObject({
  id: shortText,
  resourceContextEnabled: z.boolean().optional(),
});
export type CoreAgentDefinitionsGetParams = z.output<
  typeof CoreAgentDefinitionsGetParamsSchema
>;

export const CoreAgentDefinitionsGetResultSchema = z.strictObject({
  agent: CoreAgentDefinitionSchema.nullable(),
});
export type CoreAgentDefinitionsGetResult = z.output<
  typeof CoreAgentDefinitionsGetResultSchema
>;

export const CoreAgentDefinitionsAccessListParamsSchema = z.strictObject({});
export type CoreAgentDefinitionsAccessListParams = z.output<
  typeof CoreAgentDefinitionsAccessListParamsSchema
>;

export const CoreAgentDefinitionsAccessListResultSchema = z.strictObject({
  checkedFor: CoreAgentCheckedContextSchema,
  allowed: z
    .array(
      z.strictObject({
        agent: CoreAgentDefinitionSchema,
        remoteId: shortText.nullable(),
      }),
    )
    .max(MAX_LIST_ITEMS),
  denied: z
    .array(
      z.strictObject({
        agentId: id,
        remoteId: shortText.nullable(),
        reason: shortText.nullable(),
      }),
    )
    .max(MAX_LIST_ITEMS),
  unchecked: z.array(id).max(MAX_LIST_ITEMS),
});
export type CoreAgentDefinitionsAccessListResult = z.output<
  typeof CoreAgentDefinitionsAccessListResultSchema
>;

export const CoreAgentDefinitionsAccessGetParamsSchema = z.strictObject({
  id: shortText,
  projectId: shortText.optional(),
  recordMissingReceipt: z.boolean().optional(),
});
export type CoreAgentDefinitionsAccessGetParams = z.output<
  typeof CoreAgentDefinitionsAccessGetParamsSchema
>;

export const CoreAgentDefinitionsAccessGetResultSchema = z.strictObject({
  checkedFor: CoreAgentCheckedContextSchema,
  agent: CoreAgentDefinitionSchema.nullable(),
});
export type CoreAgentDefinitionsAccessGetResult = z.output<
  typeof CoreAgentDefinitionsAccessGetResultSchema
>;

export const CoreAgentDefinitionsAccessDenialSchema = z.strictObject({
  access: z.literal('denied'),
  remoteId: shortText.nullable(),
  reason: shortText.nullable(),
});
export type CoreAgentDefinitionsAccessDenial = z.output<
  typeof CoreAgentDefinitionsAccessDenialSchema
>;

export const CoreAgentDefinitionsSaveParamsSchema = z.strictObject({
  id: shortText.optional(),
  name: z.string().max(1_024),
  modelIdSlug: shortText.optional(),
  baseModel: shortText,
  instructions: instructionsString,
  pluginSelections: CoreAgentPluginSelectionsSchema,
  expectedImportedContentHash: hashString.optional(),
  resourceContextEnabled: z.boolean().optional(),
});
export type CoreAgentDefinitionsSaveParams = z.output<
  typeof CoreAgentDefinitionsSaveParamsSchema
>;

export const CoreAgentDefinitionsSaveResultSchema = z.strictObject({
  agent: CoreAgentDefinitionSchema,
});
export type CoreAgentDefinitionsSaveResult = z.output<
  typeof CoreAgentDefinitionsSaveResultSchema
>;

export const CoreAgentDefinitionsDeleteParamsSchema = z.strictObject({
  id: shortText,
  importedShare: z
    .strictObject({
      remoteId: shortText,
      contentHash: shortText,
    })
    .optional(),
  rollbackContentHash: z.string().max(512).optional(),
  resourceContextEnabled: z.boolean().optional(),
});
export type CoreAgentDefinitionsDeleteParams = z.output<
  typeof CoreAgentDefinitionsDeleteParamsSchema
>;

export const CoreAgentDefinitionsRemovedProvenanceSchema = z.strictObject({
  id: shortText,
  importedFromRemoteId: shortText.optional(),
  publicShareExternalId: shortText.optional(),
});
export type CoreAgentDefinitionsRemovedProvenance = z.output<
  typeof CoreAgentDefinitionsRemovedProvenanceSchema
>;

export const CoreAgentDefinitionsDeleteResultSchema = z.strictObject({
  deleted: z.boolean(),
  removedProvenance: CoreAgentDefinitionsRemovedProvenanceSchema.optional(),
});
export type CoreAgentDefinitionsDeleteResult = z.output<
  typeof CoreAgentDefinitionsDeleteResultSchema
>;

export const CoreAgentDefinitionsDetectPublicParamsSchema = z.strictObject({
  agent: CoreAgentSharedDocumentSchema,
  externalId: shortText,
  contentHash: shortText,
  package: CoreAgentPackageSummarySchema.optional(),
  resolvedPluginSelections: CoreAgentPluginSelectionsSchema.optional(),
  resourceContextEnabled: z.boolean().optional(),
});
export type CoreAgentDefinitionsDetectPublicParams = z.output<
  typeof CoreAgentDefinitionsDetectPublicParamsSchema
>;

export const CoreAgentDefinitionsDetectPublicResultSchema = z.strictObject({
  agent: CoreAgentDefinitionSchema.nullable(),
});
export type CoreAgentDefinitionsDetectPublicResult = z.output<
  typeof CoreAgentDefinitionsDetectPublicResultSchema
>;

export const CoreAgentDefinitionsImportPublicParamsSchema = z.strictObject({
  agent: CoreAgentSharedDocumentSchema,
  externalId: shortText,
  contentHash: shortText,
  package: CoreAgentPackageSummarySchema.optional(),
  installMissing: z.boolean().optional(),
  resolvedPluginSelections: CoreAgentPluginSelectionsSchema.optional(),
  resourceContextEnabled: z.boolean().optional(),
});
export type CoreAgentDefinitionsImportPublicParams = z.output<
  typeof CoreAgentDefinitionsImportPublicParamsSchema
>;

export const CoreAgentDefinitionsImportPublicResultSchema = z.strictObject({
  agent: CoreAgentDefinitionSchema,
  alreadyInstalled: z.boolean(),
  existingBeforeImport: CoreAgentDefinitionSchema.nullable(),
});
export type CoreAgentDefinitionsImportPublicResult = z.output<
  typeof CoreAgentDefinitionsImportPublicResultSchema
>;

export const CoreAgentDefinitionsImportReadinessParamsSchema = z.strictObject({
  agentId: shortText,
  sharedAgent: CoreAgentSharedDetailSchema.optional(),
  matchedRefs: z.array(shortText).max(MAX_SELECTION_ITEMS).optional(),
  unmatchedRefs: z.array(shortText).max(MAX_SELECTION_ITEMS).optional(),
  requirementProbes: z
    .array(CoreAgentPackageRequirementAvailabilitySchema)
    .max(MAX_PACKAGE_ITEMS)
    .optional(),
});
export type CoreAgentDefinitionsImportReadinessParams = z.output<
  typeof CoreAgentDefinitionsImportReadinessParamsSchema
>;

export const CoreAgentDefinitionsImportReadinessResultSchema = z.strictObject({
  agent: CoreAgentSharedDetailSchema,
  matchedRefs: z.array(shortText).max(MAX_SELECTION_ITEMS),
  unmatchedRefs: z.array(shortText).max(MAX_SELECTION_ITEMS),
  requirements: z
    .array(CoreAgentPackageEvaluatedRequirementSchema)
    .max(MAX_PACKAGE_ITEMS),
});
export type CoreAgentDefinitionsImportReadinessResult = z.output<
  typeof CoreAgentDefinitionsImportReadinessResultSchema
>;

export const CoreAgentDefinitionsPublicImportReadinessParamsSchema =
  z.strictObject({
    agent: CoreAgentSharedDocumentSchema,
    externalId: shortText,
    contentHash: shortText,
    package: CoreAgentPackageSummarySchema.optional(),
    requirementProbes: z
      .array(CoreAgentPackageRequirementAvailabilitySchema)
      .max(MAX_PACKAGE_ITEMS)
      .optional(),
  });
export type CoreAgentDefinitionsPublicImportReadinessParams = z.output<
  typeof CoreAgentDefinitionsPublicImportReadinessParamsSchema
>;

export const CoreAgentDefinitionsPublicImportReadinessResultSchema =
  CoreAgentPackageReadinessSchema;
export type CoreAgentDefinitionsPublicImportReadinessResult = z.output<
  typeof CoreAgentDefinitionsPublicImportReadinessResultSchema
>;

export const CoreAgentDefinitionsUninstallPublicParamsSchema = z.strictObject({
  agentId: shortText,
  externalId: shortText,
  contentHash: shortText,
  resourceContextEnabled: z.boolean().optional(),
});
export type CoreAgentDefinitionsUninstallPublicParams = z.output<
  typeof CoreAgentDefinitionsUninstallPublicParamsSchema
>;

export const CoreAgentDefinitionsUninstallPublicResultSchema = z.strictObject({
  deleted: z.boolean(),
  removedProvenance: CoreAgentDefinitionsRemovedProvenanceSchema.optional(),
});
export type CoreAgentDefinitionsUninstallPublicResult = z.output<
  typeof CoreAgentDefinitionsUninstallPublicResultSchema
>;

export const CoreAgentDefinitionsEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});
export type CoreAgentDefinitionsEventsParams = z.output<
  typeof CoreAgentDefinitionsEventsParamsSchema
>;

export const CoreAgentDefinitionsEventsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});
export type CoreAgentDefinitionsEventsOpenResult = z.output<
  typeof CoreAgentDefinitionsEventsOpenResultSchema
>;

export const CoreAgentDefinitionsEventsItemSchema = z.strictObject({
  reason: z.enum([
    'saved',
    'deleted',
    'imported_public',
    'uninstalled_public',
    'updated',
  ]),
  agentId: shortText.nullable(),
  changedAt: z.iso.datetime({ offset: true }),
});
export type CoreAgentDefinitionsEventsItem = z.output<
  typeof CoreAgentDefinitionsEventsItemSchema
>;

export const CoreAgentDefinitionsErrorSchema = inherentOperationErrorSchema(
  CORE_AGENT_DEFINITIONS_ERROR_CODES,
);

export const CoreAgentDefinitionsAccessErrorSchema =
  inherentOperationErrorSchema([
    ...CORE_AGENT_DEFINITIONS_ERROR_CODES,
    ...CORE_AGENT_SHARING_ERROR_CODES,
  ]);

export const CoreAgentDefinitionsWriteErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_AGENT_DEFINITIONS_ERROR_CODES).optional(),
  });

export const CoreAgentDefinitionsEventsEndSchema = CanopyStreamEndSchema.extend(
  {
    error: CoreAgentDefinitionsErrorSchema.nullable(),
  },
);
export type CoreAgentDefinitionsEventsEnd = z.output<
  typeof CoreAgentDefinitionsEventsEndSchema
>;

const BASE = {
  plane: 'core',
  domain: 'agentDefinitions',
  version: 1,
  placement: 'core-only',
} as const;

export const CORE_AGENT_DEFINITIONS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.agentDefinitions.list': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_DEFINITIONS_GRANTS.read],
      params: CoreAgentDefinitionsListParamsSchema,
      result: CoreAgentDefinitionsListResultSchema,
      error: CoreAgentDefinitionsErrorSchema,
    }),
    'core.agentDefinitions.get': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_DEFINITIONS_GRANTS.read],
      params: CoreAgentDefinitionsGetParamsSchema,
      result: CoreAgentDefinitionsGetResultSchema,
      error: CoreAgentDefinitionsErrorSchema,
    }),
    'core.agentDefinitions.detectPublic': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_DEFINITIONS_GRANTS.read],
      params: CoreAgentDefinitionsDetectPublicParamsSchema,
      result: CoreAgentDefinitionsDetectPublicResultSchema,
      error: CoreAgentDefinitionsErrorSchema,
    }),
    'core.agentDefinitions.importReadiness': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_DEFINITIONS_GRANTS.read],
      params: CoreAgentDefinitionsImportReadinessParamsSchema,
      result: CoreAgentDefinitionsImportReadinessResultSchema,
      error: CoreAgentDefinitionsErrorSchema,
    }),
    'core.agentDefinitions.publicImportReadiness': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_DEFINITIONS_GRANTS.read],
      params: CoreAgentDefinitionsPublicImportReadinessParamsSchema,
      result: CoreAgentDefinitionsPublicImportReadinessResultSchema,
      error: CoreAgentDefinitionsErrorSchema,
    }),
  });

export const CORE_AGENT_DEFINITIONS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.agentDefinitions.access.list': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_DEFINITIONS_GRANTS.read],
      params: CoreAgentDefinitionsAccessListParamsSchema,
      result: CoreAgentDefinitionsAccessListResultSchema,
      error: CoreAgentDefinitionsAccessErrorSchema,
    }),
    'core.agentDefinitions.access.get': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_DEFINITIONS_GRANTS.read],
      params: CoreAgentDefinitionsAccessGetParamsSchema,
      result: CoreAgentDefinitionsAccessGetResultSchema,
      error: CoreAgentDefinitionsAccessErrorSchema,
    }),
    'core.agentDefinitions.save': defineCanopyInstruction({
      ...BASE,
      idempotency: 'none',
      requiredGrants: [CORE_AGENT_DEFINITIONS_GRANTS.write],
      params: CoreAgentDefinitionsSaveParamsSchema,
      result: CoreAgentDefinitionsSaveResultSchema,
      error: CoreAgentDefinitionsWriteErrorSchema,
    }),
    'core.agentDefinitions.delete': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_DEFINITIONS_GRANTS.write],
      params: CoreAgentDefinitionsDeleteParamsSchema,
      result: CoreAgentDefinitionsDeleteResultSchema,
      error: CoreAgentDefinitionsErrorSchema,
    }),
    'core.agentDefinitions.importPublic': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_DEFINITIONS_GRANTS.write],
      params: CoreAgentDefinitionsImportPublicParamsSchema,
      result: CoreAgentDefinitionsImportPublicResultSchema,
      error: CoreAgentDefinitionsErrorSchema,
    }),
    'core.agentDefinitions.uninstallPublic': defineCanopyInstruction({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_DEFINITIONS_GRANTS.write],
      params: CoreAgentDefinitionsUninstallPublicParamsSchema,
      result: CoreAgentDefinitionsUninstallPublicResultSchema,
      error: CoreAgentDefinitionsErrorSchema,
    }),
  });

export const CORE_AGENT_DEFINITIONS_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.agentDefinitions.events': defineCanopyStream({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_AGENT_DEFINITIONS_GRANTS.read],
      params: CoreAgentDefinitionsEventsParamsSchema,
      openResult: CoreAgentDefinitionsEventsOpenResultSchema,
      item: CoreAgentDefinitionsEventsItemSchema,
      end: CoreAgentDefinitionsEventsEndSchema,
      error: CoreAgentDefinitionsErrorSchema,
    }),
  });

interface ProjectableSchema {
  readonly _zod: {
    readonly def: {
      readonly type: string;
      readonly shape?: Readonly<Record<string, ProjectableSchema>>;
      readonly element?: ProjectableSchema;
      readonly innerType?: ProjectableSchema;
      readonly in?: ProjectableSchema;
      readonly options?: readonly ProjectableSchema[];
    };
  };
  safeParse(value: unknown): { readonly success: boolean };
}

function projectOntoSchema(schema: ProjectableSchema, value: unknown): unknown {
  const def = schema._zod.def;
  switch (def.type) {
    case 'optional':
    case 'nullable':
    case 'default':
    case 'readonly':
      return value === undefined || value === null || !def.innerType
        ? value
        : projectOntoSchema(def.innerType, value);
    case 'pipe':
      return def.in ? projectOntoSchema(def.in, value) : value;
    case 'object': {
      if (
        !def.shape ||
        typeof value !== 'object' ||
        value === null ||
        Array.isArray(value)
      ) {
        return value;
      }
      const source = value as Record<string, unknown>;
      const projected: Record<string, unknown> = {};
      for (const [key, field] of Object.entries(def.shape)) {
        if (Object.prototype.hasOwnProperty.call(source, key)) {
          projected[key] = projectOntoSchema(field, source[key]);
        }
      }
      return projected;
    }
    case 'array': {
      const element = def.element;
      return Array.isArray(value) && element
        ? value.map((item) => projectOntoSchema(element, item))
        : value;
    }
    case 'union':
      for (const option of def.options ?? []) {
        const projected = projectOntoSchema(option, value);
        if (option.safeParse(projected).success) return projected;
      }
      return value;
    default:
      return value;
  }
}

export type CoreAgentDefinitionsQueryName =
  keyof typeof CORE_AGENT_DEFINITIONS_QUERY_DEFINITIONS;
export type CoreAgentDefinitionsInstructionName =
  keyof typeof CORE_AGENT_DEFINITIONS_INSTRUCTION_DEFINITIONS;
export type CoreAgentDefinitionsQueryParams<
  K extends CoreAgentDefinitionsQueryName,
> = z.output<(typeof CORE_AGENT_DEFINITIONS_QUERY_DEFINITIONS)[K]['params']>;
export type CoreAgentDefinitionsQueryResult<
  K extends CoreAgentDefinitionsQueryName,
> = z.output<(typeof CORE_AGENT_DEFINITIONS_QUERY_DEFINITIONS)[K]['result']>;
export type CoreAgentDefinitionsInstructionParams<
  K extends CoreAgentDefinitionsInstructionName,
> = z.input<
  (typeof CORE_AGENT_DEFINITIONS_INSTRUCTION_DEFINITIONS)[K]['params']
>;
export type CoreAgentDefinitionsInstructionResult<
  K extends CoreAgentDefinitionsInstructionName,
> = z.output<
  (typeof CORE_AGENT_DEFINITIONS_INSTRUCTION_DEFINITIONS)[K]['result']
>;

export function projectCoreAgentDefinitionsParams<Params>(
  operation:
    | CoreAgentDefinitionsQueryName
    | CoreAgentDefinitionsInstructionName,
  params: Params,
): Params {
  const definition =
    operation in CORE_AGENT_DEFINITIONS_QUERY_DEFINITIONS
      ? CORE_AGENT_DEFINITIONS_QUERY_DEFINITIONS[
          operation as CoreAgentDefinitionsQueryName
        ]
      : CORE_AGENT_DEFINITIONS_INSTRUCTION_DEFINITIONS[
          operation as CoreAgentDefinitionsInstructionName
        ];
  return projectOntoSchema(definition.params, params) as Params;
}
