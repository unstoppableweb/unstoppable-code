import { z } from 'zod';
import { SelectionRefOwnerSchema } from '../../../plugins/selection-ref-owner';
import { isSafePortableRelativePath } from '../../../safe-relative-path';
import { CanopyRequestMetadataSchema } from '../../common';
import { isHostAbsolutePath } from './host-paths';
import { CoreWorkspaceCloudSettingsSchema } from './reads';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyKeyedRetryDirectiveSchema,
} from '../../errors';
import { boundedRecord } from '../../bounded-record';

const slug = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[a-z0-9][a-z0-9-]*$/);
const revision = z.number().int().nonnegative();
const keyedMeta = CanopyRequestMetadataSchema.extend({
  idempotencyKey: z.string().min(1).max(512),
});
const openResult = <Shape extends z.ZodRawShape>(
  shape: Shape,
): z.ZodObject<Shape, z.core.$catchall<typeof CanopyJsonValueSchema>> =>
  z.object(shape).catchall(CanopyJsonValueSchema);

const WORKSPACE_KEYED_CODES = [
  'core.workspace.idempotencyKeyReused',
  'core.workspace.requestInProgress',
  'core.workspace.recoveryRequired',
  'core.workspace.outcomeExpired',
] as const;
const WORKTREE_KEYED_CODES = [
  'core.worktree.idempotencyKeyReused',
  'core.worktree.requestInProgress',
  'core.worktree.recoveryRequired',
  'core.worktree.outcomeExpired',
] as const;

const hookAction = z.union([
  z.strictObject({
    type: z.literal('command'),
    command: z.string(),
    shell: z
      .strictObject({
        windows: z.enum(['cmd', 'powershell', 'bash']).optional(),
        mac: z.enum(['zsh', 'bash']).optional(),
        linux: z.enum(['bash', 'zsh']).optional(),
      })
      .optional(),
    interactive: z.literal(true).optional(),
  }),
  z
    .object({ type: z.literal('chat'), prompt: z.string() })
    .catchall(CanopyJsonValueSchema),
  z
    .object({
      type: z.literal('pipeline'),
      source: z.enum(['bundled', 'local', 'project', 'curated']),
      id: z.string().min(1),
    })
    .catchall(CanopyJsonValueSchema),
]);
export const CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS = 256;
export const CORE_WORKSPACE_HOOK_ACTIONS_MAX_ITEMS = 64;
export const CORE_WORKSPACE_DEV_SERVER_PATTERNS_MAX_ITEMS = 8;
export const CORE_WORKSPACE_DESTRUCTIVE_APPROVALS_MAX_ITEMS = 1_000;
export const CORE_WORKSPACE_HOOK_MAP_MAX_ENTRIES = 256;
export const CORE_WORKSPACE_SCRIPT_MAP_MAX_ENTRIES = 256;

const hookMap = boundedRecord(
  z.record(
    z.string().min(1).max(512).meta({ type: undefined }),
    z.array(hookAction).max(CORE_WORKSPACE_HOOK_ACTIONS_MAX_ITEMS).nullable(),
  ),
  CORE_WORKSPACE_HOOK_MAP_MAX_ENTRIES,
);

export const CoreWorkspaceHooksUpdateParamsSchema = z.strictObject({
  workspaceId: slug,
  expectedRevision: revision.optional(),
  change: z.union([
    z.strictObject({ kind: z.literal('replace'), hooks: hookMap.optional() }),
    z.strictObject({
      kind: z.literal('repositories'),
      repos: z
        .array(z.strictObject({ repoId: slug, hooks: hookMap.optional() }))
        .max(CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS),
    }),
  ]),
  _meta: keyedMeta,
});
export type CoreWorkspaceHooksUpdateParams = z.output<
  typeof CoreWorkspaceHooksUpdateParamsSchema
>;

export const CoreWorkspaceHooksUpdateResultSchema = openResult({});
export type CoreWorkspaceHooksUpdateResult = z.output<
  typeof CoreWorkspaceHooksUpdateResultSchema
>;

export const CoreWorkspaceHooksUpdateErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.workspace.readOnly',
        'core.workspace.configurationUnavailable',
        'core.workspace.repositoryNotFound',
        'core.workspace.revisionConflict',
        ...WORKSPACE_KEYED_CODES,
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const CORE_WORKSPACE_PLUGIN_SELECTION_MAX_ITEMS = 1_000;

const ref = <Shape extends z.ZodRawShape>(
  shape: Shape,
): z.ZodArray<z.ZodObject<Shape, z.core.$strict>> =>
  z.array(z.strictObject(shape)).max(CORE_WORKSPACE_PLUGIN_SELECTION_MAX_ITEMS);

export const CoreWorkspacePluginSelectionsSchema = z.strictObject({
  collectionIds: z
    .array(z.string())
    .max(CORE_WORKSPACE_PLUGIN_SELECTION_MAX_ITEMS),
  skillRefs: ref({
    sourceId: z.string(),
    skillName: z.string(),
    owner: SelectionRefOwnerSchema.optional(),
  }),
  pluginRefs: ref({
    marketplaceId: z.string(),
    pluginName: z.string(),
    owner: SelectionRefOwnerSchema.optional(),
  }),
  mcpServerRefs: ref({
    serverId: z.string(),
    configId: z.string(),
    owner: SelectionRefOwnerSchema.optional(),
  }).optional(),
  mcpHttpAuthPreferences: z
    .array(
      z.strictObject({
        target: z.union([
          z.strictObject({
            kind: z.literal('standalone'),
            serverId: z.string(),
            configId: z.string(),
          }),
          z.strictObject({
            kind: z.literal('plugin'),
            marketplaceId: z.string(),
            pluginName: z.string(),
            serverName: z.string(),
          }),
        ]),
        handler: z.enum(['canopy', 'provider', 'account']),
      }),
    )
    .max(CORE_WORKSPACE_PLUGIN_SELECTION_MAX_ITEMS)
    .optional(),
  unresolvedCapabilities: z
    .array(
      z.strictObject({
        kind: z.enum(['plugin', 'mcp', 'skill']),
        sourceId: z.string().min(1).max(256),
        catalogId: z.string().min(1).max(256),
        name: z.string().min(1).max(256),
      }),
    )
    .max(200)
    .optional(),
});
export type CoreWorkspacePluginSelections = z.output<
  typeof CoreWorkspacePluginSelectionsSchema
>;

export const CoreWorkspaceMcpRefIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^\S(?:[\s\S]*\S)?$/);

export const CoreWorkspaceMcpAccountRefSchema = z.strictObject({
  serverId: CoreWorkspaceMcpRefIdSchema.regex(/^[^/\\\0]*$/)
    .refine((id) => id !== '.' && id !== '..')
    .refine((id) => !id.startsWith('account:')),
  configId: CoreWorkspaceMcpRefIdSchema,
});

export const CORE_WORKSPACE_PLUGINS_UPDATE_ADD_MCP_ACCOUNT_REVISION = 2;

export const CORE_WORKSPACE_PLUGINS_UPDATE_ACCOUNT_MCP_REFS_REVISION = 3;

export const CoreWorkspacePluginsUpdateParamsSchema = z.strictObject({
  workspaceId: slug,
  expectedRevision: revision.optional(),
  change: z.union([
    z.strictObject({
      kind: z.literal('setDefaults'),
      defaultPluginSelections: CoreWorkspacePluginSelectionsSchema.nullable(),
      expectedDefaultPluginSelectionsRevision: z
        .number()
        .int()
        .min(0)
        .optional(),
    }),
    z.strictObject({
      kind: z.literal('selectRecommended'),
      selections: z
        .array(
          z.union([
            z.strictObject({
              kind: z.literal('skill'),
              sourceId: z.string(),
              skillName: z.string(),
            }),
            z.strictObject({
              kind: z.literal('plugin'),
              marketplaceId: z.string(),
              pluginName: z.string(),
            }),
          ]),
        )
        .max(CORE_WORKSPACE_PLUGIN_SELECTION_MAX_ITEMS),
      optOutKeys: z
        .array(z.string())
        .max(CORE_WORKSPACE_PLUGIN_SELECTION_MAX_ITEMS),
      clearOptOutKeys: z
        .array(z.string())
        .max(CORE_WORKSPACE_PLUGIN_SELECTION_MAX_ITEMS),
    }),
    z.strictObject({
      kind: z.literal('addMcpAccount'),
      ref: CoreWorkspaceMcpAccountRefSchema,
      replaceConfigIds: z.array(CoreWorkspaceMcpRefIdSchema).max(64),
      onlyIfNoneSelected: z.boolean(),
      expectedOwner: z
        .strictObject({
          organizationId: z.string().min(1).max(256).regex(/\S/),
          projectId: z.string().min(1).max(256).regex(/\S/).optional(),
        })
        .optional(),
    }),
  ]),
  _meta: keyedMeta,
});
export type CoreWorkspacePluginsUpdateParams = z.output<
  typeof CoreWorkspacePluginsUpdateParamsSchema
>;

export const CoreWorkspacePluginsUpdateResultSchema = openResult({
  workspaceId: slug,
  written: z.boolean(),
  defaultPluginSelections: CoreWorkspacePluginSelectionsSchema.optional(),
  recommendedPluginOptOutKeys: z.array(z.string()).optional(),
  skipped: z
    .enum(['alreadySelected', 'ownerChanged', 'unresolvedSelection'])
    .optional(),
  warnings: z.array(z.string()).optional(),
});
export type CoreWorkspacePluginsUpdateResult = z.output<
  typeof CoreWorkspacePluginsUpdateResultSchema
>;

export const CoreWorkspacePluginsUpdateErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.workspace.notFound',
        'core.workspace.configurationUnavailable',
        'core.workspace.revisionConflict',
        ...WORKSPACE_KEYED_CODES,
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

const MAX_RETENTION_DAYS = 36_500;
const days = (minimum: number): z.ZodNullable<z.ZodNumber> =>
  z.number().int().min(minimum).max(MAX_RETENTION_DAYS).nullable();

export const CoreWorkspaceRetentionUpdateParamsSchema = z.strictObject({
  workspaceId: slug,
  expectedRevision: revision.optional(),
  patch: z.strictObject({
    archiveRetentionDays: days(0),
    autoArchiveDays: days(1).optional(),
    autoArchiveDeleteBranch: z.boolean().optional(),
  }),
  _meta: keyedMeta,
});
export type CoreWorkspaceRetentionUpdateParams = z.output<
  typeof CoreWorkspaceRetentionUpdateParamsSchema
>;

export const CoreWorkspaceRetentionUpdateResultSchema = openResult({
  workspaceId: slug,
  activityBaselineRecorded: z.boolean(),
});
export type CoreWorkspaceRetentionUpdateResult = z.output<
  typeof CoreWorkspaceRetentionUpdateResultSchema
>;

export const CoreWorkspaceRetentionUpdateErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.workspace.notFound',
        'core.workspace.configurationUnavailable',
        'core.workspace.invalidState',
        'core.workspace.revisionConflict',
        ...WORKSPACE_KEYED_CODES,
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

const starterPrompts = z
  .array(
    z.strictObject({
      id: z.string().min(1).max(128).regex(/\S/),
      text: z.string().min(1).max(2_000).regex(/\S/),
    }),
  )
  .max(15)
  .refine(
    (prompts) => new Set(prompts.map(({ id }) => id)).size === prompts.length,
    'Duplicate starter prompt id',
  );

const startPagePath = (blank: boolean): z.ZodString =>
  z
    .string()
    .min(1)
    .max(4096)
    .regex(
      new RegExp(
        `^${blank ? '' : String.raw`(?=[\s\S]*\S)`}${String.raw`(?![A-Za-z]:)(?!\.\.?(?:\/|$))(?![\s\S]*\/\.\.?(?:\/|$))[^/\\]+(?:\/[^/\\]+)*$`}`,
      ),
    )
    .refine(isSafePortableRelativePath, 'Not a safe relative path');

type WireStartPage =
  | { kind: 'file'; repoId?: string; path: string }
  | { kind: 'url'; url: string }
  | null;
const startPageSchema = (
  cowork: boolean,
): z.ZodType<WireStartPage, WireStartPage> => {
  const url = z.url({ protocol: /^https?$/ });
  return z.union([
    z.strictObject({
      kind: z.literal('file'),
      repoId: z
        .string()
        .regex(/^[A-Za-z0-9_-]+$/)
        .optional(),
      path: startPagePath(cowork),
    }),
    z.strictObject({
      kind: z.literal('url'),
      url: (cowork ? url : url.max(4096)).meta({ pattern: '^https?://' }),
    }),
    z.null(),
  ]);
};
export const CoreWorkspaceSourceStartPageSchema = startPageSchema(false);

export const CORE_WORKSPACE_COWORK_UPDATE_SCHEMA_REVISION = 2;

export const CORE_WORKSPACE_COWORK_UPDATE_WORK_ENTRY_BASELINE_REVISION = 3;

export const CORE_WORKSPACE_COWORK_UPDATE_ACCOUNT_MCP_REFS_REVISION = 4;

export const CORE_WORKSPACE_COWORK_LIST_MAX_ITEMS = 1_000_000;
const coworkList = <T extends z.ZodType>(item: T): z.ZodArray<T> =>
  z.array(item).max(CORE_WORKSPACE_COWORK_LIST_MAX_ITEMS);
const presetSelections = CoreWorkspacePluginSelectionsSchema.shape;
const CoworkPresetPluginSelectionsSchema =
  CoreWorkspacePluginSelectionsSchema.extend({
    collectionIds: coworkList(z.string()),
    skillRefs: coworkList(presetSelections.skillRefs.element),
    pluginRefs: coworkList(presetSelections.pluginRefs.element),
    mcpServerRefs: coworkList(
      presetSelections.mcpServerRefs.unwrap().element,
    ).optional(),
    mcpHttpAuthPreferences: coworkList(
      presetSelections.mcpHttpAuthPreferences.unwrap().element,
    ).optional(),
  });

export const CoreWorkspaceCoworkUpdateParamsSchema = z.strictObject({
  workspaceId: slug,
  expectedRevision: revision.optional(),
  revision: z.literal(CORE_WORKSPACE_COWORK_UPDATE_SCHEMA_REVISION).optional(),
  settings: z.strictObject({
    description: z.string().optional(),
    defaultModel: z.string().nullable().optional(),
    defaultPresetId: z.string().optional(),
    presets: coworkList(
      z.object({
        id: z.string(),
        name: z.string(),
        description: z.string().optional(),
        pluginSelections: CoworkPresetPluginSelectionsSchema,
      }),
    ).optional(),
    archiveRetentionDays: days(0).optional(),
    autoArchiveDays: days(1).optional(),
    deletionRetentionDays: z
      .number()
      .int()
      .min(1)
      .max(MAX_RETENTION_DAYS)
      .optional(),
    starterPrompts: starterPrompts.optional(),
    startPage: startPageSchema(true).optional(),
  }),
  _meta: keyedMeta,
});
export type CoreWorkspaceCoworkUpdateParams = z.output<
  typeof CoreWorkspaceCoworkUpdateParamsSchema
>;

export const CoreWorkspaceCoworkUpdateResultSchema = openResult({
  workspaceId: slug,
  warnings: z.array(z.string()).optional(),
  cloudSettings: CoreWorkspaceCloudSettingsSchema.optional(),
});
export type CoreWorkspaceCoworkUpdateResult = z.output<
  typeof CoreWorkspaceCoworkUpdateResultSchema
>;

export const CoreWorkspaceCoworkUpdateErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.workspace.notFound',
        'core.workspace.configurationUnavailable',
        'core.workspace.invalidState',
        'core.workspace.revisionConflict',
        ...WORKSPACE_KEYED_CODES,
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const CoreWorktreeHooksSetPausedParamsSchema = z.strictObject({
  workspaceId: slug,
  worktreeId: slug,
  expectedRevision: revision.optional(),
  change: z.union([
    z.strictObject({
      kind: z.literal('replace'),
      pausedHookKeys: z
        .array(z.string())
        .max(CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS),
    }),
    z.strictObject({
      kind: z.enum(['pause', 'resume']),
      hookKeys: z
        .array(z.string())
        .max(CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS),
    }),
  ]),
  _meta: keyedMeta,
});
export type CoreWorktreeHooksSetPausedParams = z.output<
  typeof CoreWorktreeHooksSetPausedParamsSchema
>;

export const CoreWorktreeHooksSetPausedResultSchema = openResult({
  worktree: openResult({
    id: z.string().min(1).max(512),
    branchName: z.string(),
    createdAt: z.string(),
    label: z.string().optional(),
    hidden: z.boolean().optional(),
    pinned: z.boolean().optional(),
    branchGroupingOverride: z.enum(['group', 'ungroup']).optional(),
    branchGroupingParentWorktreeId: z.string().optional(),
    trackedBaseBranch: z.string().nullable().optional(),
    trackedRepoBaseBranches: z
      .record(z.string(), z.string())
      .meta({ propertyNames: undefined })
      .optional(),
    includedRepoIds: z.array(z.string()).optional(),
    setupPhase: z.enum(['git-pending', 'git-ready']).optional(),
    pausedHookKeys: z.array(z.string()).optional(),
  }),
  pausedHookKeys: z.array(z.string()),
  changed: z.boolean(),
});
export type CoreWorktreeHooksSetPausedResult = z.output<
  typeof CoreWorktreeHooksSetPausedResultSchema
>;

export const CoreWorktreeHooksSetPausedErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.worktree.readOnly',
        'core.worktree.notFound',
        'core.worktree.listUnavailable',
        'core.worktree.revisionConflict',
        ...WORKTREE_KEYED_CODES,
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

const opaqueId = z.string().min(1).max(512);

export const CoreWorktreeReorderParamsSchema = z.strictObject({
  workspaceId: opaqueId,
  activeWorktreeId: opaqueId,
  overWorktreeId: opaqueId,
  expectedRevision: revision.optional(),
  _meta: keyedMeta,
});
export type CoreWorktreeReorderParams = z.output<
  typeof CoreWorktreeReorderParamsSchema
>;

export const CoreWorktreeReorderResultSchema = z.strictObject({});
export type CoreWorktreeReorderResult = z.output<
  typeof CoreWorktreeReorderResultSchema
>;

export const CoreWorktreeReorderErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'core.worktree.revisionConflict',
      'core.worktree.notFound',
      'core.worktree.readOnly',
      ...WORKTREE_KEYED_CODES,
    ])
    .optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export const CORE_WORKTREE_PIPELINE_RESULTS_SEEN_MAX_ITEMS = 1_000;

const nonHostPathString = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => !isHostAbsolutePath(value), 'Unexpected host path.');

export const CoreWorktreePipelineResultsMarkSeenParamsSchema = z.strictObject({
  workspaceId: slug,
  worktreeId: slug,
  expectedCreatedAt: nonHostPathString,
  seen: z
    .array(nonHostPathString)
    .max(CORE_WORKTREE_PIPELINE_RESULTS_SEEN_MAX_ITEMS),
  unseen: z
    .array(nonHostPathString)
    .max(CORE_WORKTREE_PIPELINE_RESULTS_SEEN_MAX_ITEMS),
  _meta: keyedMeta,
});
export type CoreWorktreePipelineResultsMarkSeenParams = z.output<
  typeof CoreWorktreePipelineResultsMarkSeenParamsSchema
>;

export const CoreWorktreePipelineResultsMarkSeenResultSchema = openResult({
  newlySeen: z.array(nonHostPathString),
});
export type CoreWorktreePipelineResultsMarkSeenResult = z.output<
  typeof CoreWorktreePipelineResultsMarkSeenResultSchema
>;

export const CoreWorktreePipelineResultsMarkSeenErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.worktree.readOnly',
        'core.worktree.notFound',
        'core.worktree.listUnavailable',
        'core.worktree.revisionConflict',
        ...WORKTREE_KEYED_CODES,
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

const guarded = {
  plane: 'core',
  version: 1,
  placement: 'core-only',
  idempotency: 'keyed',
} as const;

export const CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.hooks.update': defineCanopyInstruction({
      ...guarded,
      domain: 'workspace',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceHooksUpdateParamsSchema,
      result: CoreWorkspaceHooksUpdateResultSchema,
      error: CoreWorkspaceHooksUpdateErrorSchema,
    }),
    'core.workspace.plugins.update': defineCanopyInstruction({
      ...guarded,
      abandonedRetry: 'same_idempotency_key',
      domain: 'workspace',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspacePluginsUpdateParamsSchema,
      result: CoreWorkspacePluginsUpdateResultSchema,
      error: CoreWorkspacePluginsUpdateErrorSchema,
    }),
    'core.workspace.retention.update': defineCanopyInstruction({
      ...guarded,
      domain: 'workspace',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceRetentionUpdateParamsSchema,
      result: CoreWorkspaceRetentionUpdateResultSchema,
      error: CoreWorkspaceRetentionUpdateErrorSchema,
    }),
    'core.workspace.cowork.update': defineCanopyInstruction({
      ...guarded,
      domain: 'workspace',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceCoworkUpdateParamsSchema,
      result: CoreWorkspaceCoworkUpdateResultSchema,
      error: CoreWorkspaceCoworkUpdateErrorSchema,
    }),
    'core.worktree.hooks.setPaused': defineCanopyInstruction({
      ...guarded,
      domain: 'worktree',
      requiredGrants: ['core.worktree.write'],
      params: CoreWorktreeHooksSetPausedParamsSchema,
      result: CoreWorktreeHooksSetPausedResultSchema,
      error: CoreWorktreeHooksSetPausedErrorSchema,
    }),
    'core.worktree.reorder': defineCanopyInstruction({
      ...guarded,
      domain: 'worktree',
      requiredGrants: ['core.worktree.write'],
      params: CoreWorktreeReorderParamsSchema,
      result: CoreWorktreeReorderResultSchema,
      error: CoreWorktreeReorderErrorSchema,
    }),
    'core.worktree.pipelineResults.markSeen': defineCanopyInstruction({
      ...guarded,
      domain: 'worktree',
      requiredGrants: ['core.worktree.write'],
      params: CoreWorktreePipelineResultsMarkSeenParamsSchema,
      result: CoreWorktreePipelineResultsMarkSeenResultSchema,
      error: CoreWorktreePipelineResultsMarkSeenErrorSchema,
    }),
  });
