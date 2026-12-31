import { z } from 'zod';
import { APPROVAL_MODES } from '../../../approval-policy';
import { CODEX_SPEEDS } from '../../../automations';
import { THINKING_LEVELS } from '../../../thinking';
import { boundedRecord } from '../../bounded-record';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import type {
  CanopyInstructionDefinition,
  CanopyQueryDefinition,
} from '../../definitions';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { CapabilitySetupUnpinnedShareablePluginRefSchema } from '../catalog/capability-setup';
import { CORE_HOOK_SOURCE_ORIGINS } from '../initiatedWork/sources';
import {
  CORE_WORKSPACE_HOOK_ACTIONS_MAX_ITEMS,
  CORE_WORKSPACE_HOOK_MAP_MAX_ENTRIES,
  CORE_WORKSPACE_PLUGIN_SELECTION_MAX_ITEMS,
  CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS,
  CoreWorkspacePluginSelectionsSchema,
} from '../workspace/guarded-commands';

/*
 * `core.hookConfig.*` operations (CAN-9909 / CAN-3166): hooks configuration
 * and worktree pause settings served by `core-daemon` over W5 workspace
 * manifests, worktree lists, layered `canopy.json` sources, and persisted PR
 * tracking snapshots. All operations are core-only and path-free.
 */

export const CORE_HOOK_CONFIG_GRANTS = {
  read: 'core.hookConfig.read',
  write: 'core.hookConfig.write',
} as const;

export const CORE_HOOK_CONFIG_QUERY_ERROR_CODES = [
  'core.hookConfig.invalidTarget',
  'core.hookConfig.notFound',
] as const;

export const CORE_HOOK_CONFIG_KEYED_CODES = [
  'core.hookConfig.idempotencyKeyReused',
  'core.hookConfig.requestInProgress',
  'core.hookConfig.recoveryRequired',
  'core.hookConfig.outcomeExpired',
] as const;

export const CORE_HOOK_CONFIG_WRITE_ERROR_CODES = [
  'core.hookConfig.readOnly',
  'core.hookConfig.notFound',
  'core.hookConfig.repositoryNotFound',
  'core.hookConfig.configurationUnavailable',
  'core.hookConfig.revisionConflict',
  ...CORE_HOOK_CONFIG_KEYED_CODES,
] as const;

export const CORE_HOOK_CONFIG_PAUSE_ERROR_CODES = [
  'core.hookConfig.readOnly',
  'core.hookConfig.notFound',
  'core.hookConfig.worktreesUnavailable',
  'core.hookConfig.revisionConflict',
  ...CORE_HOOK_CONFIG_KEYED_CODES,
] as const;

const s = z.strictObject;
const str = (max: number): z.ZodString => z.string().min(1).max(max);
const maxStr = (max: number): z.ZodString => z.string().max(max);
const optBool = (): z.ZodOptional<z.ZodBoolean> => z.boolean().optional();
const optStr = (max: number): z.ZodOptional<z.ZodString> => str(max).optional();

/** Identifier charset matching desktop `validateId`. */
const slug = str(512).regex(/^[a-z0-9][a-z0-9-]*$/);
const revision = z.number().int().nonnegative();
// Composite hook keys include target + optional repoId + triggerName
// (`workspace-repo:<slug(<=512)>:<triggerName(<=512)>` -> max 1040 chars).
const hookKeySchema = str(1088);
const keyedMeta = CanopyRequestMetadataSchema.extend({
  idempotencyKey: str(512),
});

const CORE_HOOK_CONFIG_MAX_PROMPT_REFERENCES = 256;
const CORE_HOOK_CONFIG_MAX_PIPELINE_INPUTS = 128;

const codexContextWindowSettingSchema = z.union([
  z.enum(['model-default', 'standard-pricing', 'maximum']),
  z.number().int().min(128_000),
]);

const agentModelConfigSchema = s({
  thinkingLevel: z.enum(THINKING_LEVELS).optional(),
  speed: z.enum(CODEX_SPEEDS).optional(),
  fastMode: optBool(),
  contextWindow: codexContextWindowSettingSchema.optional(),
});

const pipelineModelConfigSchema = s({
  speed: z.enum(CODEX_SPEEDS).optional(),
  fastMode: optBool(),
});

const configuredPromptReferenceSchema = z.discriminatedUnion('kind', [
  s({
    kind: z.literal('file'),
    textStart: z.number().int().nonnegative(),
    displayText: str(1024),
    root: z.discriminatedUnion('kind', [
      s({ kind: z.literal('workspace') }),
      s({ kind: z.literal('repo'), repoId: slug }),
    ]),
    relativePath: str(2048),
  }),
  s({
    kind: z.literal('plugin'),
    textStart: z.number().int().nonnegative(),
    displayText: str(1024),
    plugin: z.discriminatedUnion('kind', [
      s({
        kind: z.literal('portable'),
        ref: CapabilitySetupUnpinnedShareablePluginRefSchema,
      }),
      s({
        kind: z.literal('installed'),
        marketplaceId: str(512),
        pluginName: str(512),
      }),
    ]),
  }),
]);

const hookPluginSelectionsSchema = CoreWorkspacePluginSelectionsSchema.extend({
  bundleIds: z
    .array(maxStr(512))
    .max(CORE_WORKSPACE_PLUGIN_SELECTION_MAX_ITEMS)
    .optional(),
});

const pipelineInputsSchema = boundedRecord(
  z.record(str(512).meta({ type: undefined }), maxStr(32_768)),
  CORE_HOOK_CONFIG_MAX_PIPELINE_INPUTS,
);

const hookActionSchema = z.discriminatedUnion('type', [
  s({
    type: z.literal('command'),
    command: maxStr(65_536),
    shell: s({
      windows: z.enum(['cmd', 'powershell', 'bash']).optional(),
      mac: z.enum(['zsh', 'bash']).optional(),
      linux: z.enum(['bash', 'zsh']).optional(),
    }).optional(),
    interactive: z.literal(true).optional(),
  }),
  s({
    type: z.literal('chat'),
    prompt: maxStr(131_072),
    executionContext: optStr(512),
    localExecutionContextOverlay: optBool(),
    promptReferences: z
      .array(configuredPromptReferenceSchema)
      .max(CORE_HOOK_CONFIG_MAX_PROMPT_REFERENCES)
      .optional(),
    planMode: optBool(),
    localPluginSelectionOverlay: optBool(),
    localPluginSelectionOverlayKey: optStr(131_072),
    model: optStr(256),
    modelConfig: agentModelConfigSchema.optional(),
    thinking: z.enum(THINKING_LEVELS).optional(),
    codexFastMode: optBool(),
    approvalMode: z.enum(APPROVAL_MODES).optional(),
    'if-command': maxStr(65_536).optional(),
    plugins: z
      .array(CapabilitySetupUnpinnedShareablePluginRefSchema)
      .max(CORE_WORKSPACE_PLUGIN_SELECTION_MAX_ITEMS)
      .optional(),
    pluginSelections: hookPluginSelectionsSchema.optional(),
    allowChatConcurrency: optBool(),
    autoArchive: optBool(),
  }),
  s({
    type: z.literal('pipeline'),
    executionContext: optStr(512),
    localExecutionContextOverlay: optBool(),
    source: z.enum(['bundled', 'local', 'project', 'curated']),
    id: str(1024),
    inputs: pipelineInputsSchema.optional(),
    modelConfig: pipelineModelConfigSchema.optional(),
    codexFastMode: optBool(),
    allowPipelineConcurrency: optBool(),
  }),
]);

const hookMapSchema = boundedRecord(
  z.record(
    str(512).meta({ type: undefined }),
    z
      .array(hookActionSchema)
      .max(CORE_WORKSPACE_HOOK_ACTIONS_MAX_ITEMS)
      .nullable(),
  ),
  CORE_WORKSPACE_HOOK_MAP_MAX_ENTRIES,
);

export const CoreHookConfigTargetKindSchema = z.enum([
  'project',
  'workspace-root',
  'workspace-repo',
]);

export const CoreHookConfigSummarySchema = s({
  workspaceLocalId: slug,
  worktreeLocalId: slug,
  hookId: hookKeySchema,
  hookKey: hookKeySchema,
  // Accommodates `repoName (<=1024) + " — " (3) + triggerName (<=512)`.
  name: str(2048),
  triggerName: str(512),
  target: CoreHookConfigTargetKindSchema,
  repoId: slug.optional(),
  repoName: optStr(1024),
  source: str(1024),
  paused: z.boolean(),
  runDisabled: optBool(),
  runDisabledReason: optStr(512),
});

// --- core.hookConfig.sources.list ------------------------------------------

const coreHookConfigSourceTargetSchema = z.discriminatedUnion('kind', [
  s({
    kind: z.literal('project'),
    workspaceId: slug,
    worktreeId: slug.optional(),
  }),
  s({
    kind: z.literal('workspace-root'),
    workspaceId: slug,
    worktreeId: slug.optional(),
  }),
  s({
    kind: z.literal('workspace-repo'),
    workspaceId: slug,
    repoId: slug,
    worktreeId: slug.optional(),
  }),
]);

const coreHookConfigSourceSchema = s({
  sourceKind: z.literal('hook'),
  triggerName: str(512),
  origin: z.enum(CORE_HOOK_SOURCE_ORIGINS),
  actions: z
    .array(hookActionSchema)
    .max(CORE_WORKSPACE_HOOK_ACTIONS_MAX_ITEMS)
    .nullable(),
});

export const CoreHookConfigSourcesListParamsSchema = s({
  target: coreHookConfigSourceTargetSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

// Up to 3 hook layers (repo canopy.json, workspace manifest, machine-local
// overrides) can each contribute up to CORE_WORKSPACE_HOOK_MAP_MAX_ENTRIES.
const CORE_HOOK_CONFIG_SOURCES_MAX_ITEMS =
  CORE_WORKSPACE_HOOK_MAP_MAX_ENTRIES * 4;

export const CoreHookConfigSourcesListResultSchema = s({
  sources: z
    .array(coreHookConfigSourceSchema)
    .max(CORE_HOOK_CONFIG_SOURCES_MAX_ITEMS),
});

// --- core.hookConfig.list & paused.get -------------------------------------

const worktreeQueryShape = {
  workspaceId: slug,
  worktreeId: slug,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
};

const worktreeQueryParams = (): z.ZodObject<
  typeof worktreeQueryShape,
  z.core.$strict
> => s(worktreeQueryShape);

export const CoreHookConfigListParamsSchema = worktreeQueryParams();

export const CoreHookConfigListResultSchema = s({
  hooks: z.array(CoreHookConfigSummarySchema),
});

export const CoreHookConfigPausedGetParamsSchema = worktreeQueryParams();

export const CoreHookConfigPausedGetResultSchema = s({
  pausedHookKeys: z.array(hookKeySchema),
});

// --- core.hookConfig.save --------------------------------------------------

export const CoreHookConfigSaveParamsSchema = s({
  workspaceId: slug,
  expectedRevision: revision.optional(),
  target: z.discriminatedUnion('kind', [
    s({ kind: z.literal('project'), hooks: hookMapSchema }),
    s({ kind: z.literal('workspace-root'), hooks: hookMapSchema }),
    s({
      kind: z.literal('workspace-repo'),
      repos: z
        .array(s({ repoId: slug, hooks: hookMapSchema.optional() }))
        .max(CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS),
    }),
  ]),
  _meta: keyedMeta,
});

export const CoreHookConfigSaveResultSchema = s({ saved: z.literal(true) });

// --- core.hookConfig.delete ------------------------------------------------

export const CoreHookConfigDeleteParamsSchema = s({
  workspaceId: slug,
  expectedRevision: revision.optional(),
  target: z.discriminatedUnion('kind', [
    s({ kind: z.literal('project') }),
    s({ kind: z.literal('workspace-root') }),
    s({
      kind: z.literal('workspace-repo'),
      repoIds: z
        .array(slug)
        .min(1)
        .max(CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS),
    }),
  ]),
  _meta: keyedMeta,
});

export const CoreHookConfigDeleteResultSchema = s({ deleted: z.literal(true) });

// --- core.hookConfig.pause.change & core.hookConfig.pause.set --------------

export const CoreHookConfigPauseChangeParamsSchema = s({
  workspaceId: slug,
  worktreeId: slug,
  expectedRevision: revision.optional(),
  kind: z.enum(['pause', 'resume']),
  selection: z.discriminatedUnion('kind', [
    s({ kind: z.literal('hook'), hookKey: hookKeySchema }),
    s({ kind: z.literal('all') }),
  ]),
  _meta: keyedMeta,
});

export const CoreHookConfigPauseSetParamsSchema = s({
  workspaceId: slug,
  worktreeId: slug,
  expectedRevision: revision.optional(),
  pausedHookKeys: z
    .array(maxStr(1088))
    .max(CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS),
  _meta: keyedMeta,
});

export const CoreHookConfigPauseResultSchema = s({
  pausedHookKeys: z.array(hookKeySchema),
  changed: z.boolean(),
});

// --- Errors ----------------------------------------------------------------

export const CoreHookConfigQueryErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_HOOK_CONFIG_QUERY_ERROR_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CoreHookConfigWriteErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_HOOK_CONFIG_WRITE_ERROR_CODES).optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export const CoreHookConfigPauseErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_HOOK_CONFIG_PAUSE_ERROR_CODES).optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

// --- Types -----------------------------------------------------------------

export type CoreHookConfigSummary = z.output<
  typeof CoreHookConfigSummarySchema
>;
export type CoreHookConfigSourcesListParams = z.output<
  typeof CoreHookConfigSourcesListParamsSchema
>;
export type CoreHookConfigSourcesListResult = z.output<
  typeof CoreHookConfigSourcesListResultSchema
>;
export type CoreHookConfigListParams = z.output<
  typeof CoreHookConfigListParamsSchema
>;
export type CoreHookConfigListResult = z.output<
  typeof CoreHookConfigListResultSchema
>;
export type CoreHookConfigPausedGetParams = z.output<
  typeof CoreHookConfigPausedGetParamsSchema
>;
export type CoreHookConfigPausedGetResult = z.output<
  typeof CoreHookConfigPausedGetResultSchema
>;
export type CoreHookConfigSaveParams = z.output<
  typeof CoreHookConfigSaveParamsSchema
>;
export type CoreHookConfigSaveResult = z.output<
  typeof CoreHookConfigSaveResultSchema
>;
export type CoreHookConfigDeleteParams = z.output<
  typeof CoreHookConfigDeleteParamsSchema
>;
export type CoreHookConfigDeleteResult = z.output<
  typeof CoreHookConfigDeleteResultSchema
>;
export type CoreHookConfigPauseChangeParams = z.output<
  typeof CoreHookConfigPauseChangeParamsSchema
>;
export type CoreHookConfigPauseSetParams = z.output<
  typeof CoreHookConfigPauseSetParamsSchema
>;
export type CoreHookConfigPauseResult = z.output<
  typeof CoreHookConfigPauseResultSchema
>;

// --- Operation registries --------------------------------------------------

const hookQuery = <P extends z.ZodType, R extends z.ZodType>(
  params: P,
  result: R,
): CanopyQueryDefinition<
  'core',
  'hookConfig',
  readonly [typeof CORE_HOOK_CONFIG_GRANTS.read],
  P,
  R
> =>
  defineCanopyQuery({
    plane: 'core',
    domain: 'hookConfig',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [CORE_HOOK_CONFIG_GRANTS.read],
    params,
    result,
    error: CoreHookConfigQueryErrorSchema,
  });

const hookInstruction = <
  P extends z.ZodType,
  R extends z.ZodType,
  E extends
    | typeof CoreHookConfigWriteErrorSchema
    | typeof CoreHookConfigPauseErrorSchema,
>(
  params: P,
  result: R,
  error: E,
): CanopyInstructionDefinition<
  'core',
  'hookConfig',
  readonly [typeof CORE_HOOK_CONFIG_GRANTS.write],
  P,
  R
> =>
  defineCanopyInstruction({
    plane: 'core',
    domain: 'hookConfig',
    version: 1,
    placement: 'core-only',
    idempotency: 'keyed',
    requiredGrants: [CORE_HOOK_CONFIG_GRANTS.write],
    params,
    result,
    error,
  });

export const CORE_HOOK_CONFIG_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.hookConfig.sources.list': hookQuery(
      CoreHookConfigSourcesListParamsSchema,
      CoreHookConfigSourcesListResultSchema,
    ),
    'core.hookConfig.list': hookQuery(
      CoreHookConfigListParamsSchema,
      CoreHookConfigListResultSchema,
    ),
    'core.hookConfig.paused.get': hookQuery(
      CoreHookConfigPausedGetParamsSchema,
      CoreHookConfigPausedGetResultSchema,
    ),
  },
);

export const CORE_HOOK_CONFIG_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.hookConfig.save': hookInstruction(
      CoreHookConfigSaveParamsSchema,
      CoreHookConfigSaveResultSchema,
      CoreHookConfigWriteErrorSchema,
    ),
    'core.hookConfig.delete': hookInstruction(
      CoreHookConfigDeleteParamsSchema,
      CoreHookConfigDeleteResultSchema,
      CoreHookConfigWriteErrorSchema,
    ),
    'core.hookConfig.pause.change': hookInstruction(
      CoreHookConfigPauseChangeParamsSchema,
      CoreHookConfigPauseResultSchema,
      CoreHookConfigPauseErrorSchema,
    ),
    'core.hookConfig.pause.set': hookInstruction(
      CoreHookConfigPauseSetParamsSchema,
      CoreHookConfigPauseResultSchema,
      CoreHookConfigPauseErrorSchema,
    ),
  });
