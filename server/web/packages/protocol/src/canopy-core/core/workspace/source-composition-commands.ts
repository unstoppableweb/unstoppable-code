import { z } from 'zod';
import { CanopyRequestMetadataSchema } from '../../common';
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
import { CORE_WORKTREE_TRACKED_REPO_BRANCHES_MAX } from '../worktree/operations';
import { CoreWorkspaceScriptValueSchema } from './metadata-commands';
import {
  CORE_WORKSPACE_DESTRUCTIVE_APPROVALS_MAX_ITEMS,
  CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS,
  CORE_WORKSPACE_SCRIPT_MAP_MAX_ENTRIES,
  CoreWorkspaceHooksUpdateParamsSchema,
  CoreWorkspaceSourceStartPageSchema,
} from './guarded-commands';

const slug = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[a-z0-9][a-z0-9-]*$/);
const opaqueId = z.string().min(1).max(512);
const revision = z.number().int().nonnegative();
const keyedMeta = CanopyRequestMetadataSchema.extend({
  idempotencyKey: z.string().min(1).max(512),
});
const warning = z.string().max(2048);
const openResult = <Shape extends z.ZodRawShape>(
  shape: Shape,
): z.ZodObject<Shape, z.core.$catchall<typeof CanopyJsonValueSchema>> =>
  z.object(shape).catchall(CanopyJsonValueSchema);

const WORKSPACE_KEYED = [
  'core.workspace.idempotencyKeyReused',
  'core.workspace.requestInProgress',
  'core.workspace.recoveryRequired',
  'core.workspace.outcomeExpired',
] as const;

const workspaceLifecycleError = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'core.workspace.notFound',
      'core.workspace.configurationUnavailable',
      'core.workspace.invalidState',
      'core.workspace.revisionConflict',
      ...WORKSPACE_KEYED,
    ])
    .optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export const CoreWorkspaceSourceRepoInitializeParamsSchema = z.strictObject({
  workspaceId: slug,
  expectedRevision: revision.optional(),
  repoName: z.string().min(1).max(512).regex(/\S/).optional(),
  _meta: keyedMeta,
});
export type CoreWorkspaceSourceRepoInitializeParams = z.output<
  typeof CoreWorkspaceSourceRepoInitializeParamsSchema
>;

export const CORE_WORKSPACE_SOURCE_WARNING_CODES = [
  'missing-remote',
  'duplicate-source-repo',
  'duplicate-repo-binding',
  'duplicate-single-project',
  'local-hook-plugin-selections',
] as const;

export const CoreWorkspaceSourceRepoInitializeResultSchema = openResult({
  workspaceId: slug,
  manifest: z.record(z.string(), CanopyJsonValueSchema),
  warnings: z.array(
    z.strictObject({
      code: z.enum(CORE_WORKSPACE_SOURCE_WARNING_CODES),
      message: warning,
      repoId: z.string().max(512).optional(),
      repoName: z.string().max(512).optional(),
    }),
  ),
});
export type CoreWorkspaceSourceRepoInitializeResult = z.output<
  typeof CoreWorkspaceSourceRepoInitializeResultSchema
>;

export const CoreWorkspaceSourceRepoInitializeErrorSchema =
  workspaceLifecycleError;

const repositoryWorkspaceKind = z.enum(['single_repo', 'multi_repo']);

export const CoreWorkspaceTypeConvertParamsSchema = z.strictObject({
  workspaceId: slug,
  expectedRevision: revision.optional(),
  targetKind: repositoryWorkspaceKind,
  claudeMdMode: z.enum(['replace', 'update', 'unchanged']).optional(),
  _meta: keyedMeta,
});
export type CoreWorkspaceTypeConvertParams = z.output<
  typeof CoreWorkspaceTypeConvertParamsSchema
>;

export const CoreWorkspaceTypeConvertResultSchema = openResult({
  workspaceId: slug,
  kind: repositoryWorkspaceKind,
});
export type CoreWorkspaceTypeConvertResult = z.output<
  typeof CoreWorkspaceTypeConvertResultSchema
>;

export const CoreWorkspaceTypeConvertErrorSchema = workspaceLifecycleError;

const scriptMap = boundedRecord(
  z.record(
    z.string().min(1).max(512).meta({ type: undefined }),
    CoreWorkspaceScriptValueSchema,
  ),
  CORE_WORKSPACE_SCRIPT_MAP_MAX_ENTRIES,
);
export const CORE_WORKSPACE_PLUGIN_REF_MAX_ENTRIES = 256;
const hookMap =
  CoreWorkspaceHooksUpdateParamsSchema.shape.change.options[0].shape.hooks.unwrap();
const startPage = CoreWorkspaceSourceStartPageSchema;

export const WorkspaceSourceChangeSelectionSchema = z.strictObject({
  variant: z.enum(['workspace', 'project']),
  createdWorktreeId: slug.optional(),
  paths: z
    .array(z.string().min(1).max(4096).nullable())
    .max(CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS),
});

export const CoreWorkspaceSourceChangesApplyParamsSchema = z.strictObject({
  workspaceId: slug,
  expectedRevision: revision.optional(),
  expectedWorktreesRevision: revision.optional(),
  target: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('existing'), worktreeId: slug }),
    z.strictObject({
      mode: z.literal('new'),
      existingWorktreeIds: z.array(slug).max(4096),
    }),
  ]),
  scripts: scriptMap.optional(),
  hooks: hookMap.optional(),
  plugins: z
    .array(
      boundedRecord(
        z.record(z.string(), CanopyJsonValueSchema),
        CORE_WORKSPACE_PLUGIN_REF_MAX_ENTRIES,
      ),
    )
    .max(500)
    .optional(),
  startPage: startPage.optional(),
  claudeMd: z.string().max(1_000_000).optional(),
  repoScriptChanges: z
    .array(z.strictObject({ repoId: slug, scripts: scriptMap }))
    .max(CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS)
    .optional(),
  repoHookChanges: z
    .array(z.strictObject({ repoId: slug, hooks: hookMap }))
    .max(CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS)
    .optional(),
  repoAdds: z
    .array(
      z.strictObject({
        repoId: slug.optional(),
        repoName: z.string().min(1).max(512),
        remoteUrl: z.string().min(1).max(4096),
        scripts: scriptMap.optional(),
        hooks: hookMap.optional(),
      }),
    )
    .max(CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS)
    .optional(),
  repoRemovals: z
    .array(slug)
    .max(CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS)
    .optional(),
  _meta: keyedMeta,
});
export type CoreWorkspaceSourceChangesApplyParams = z.output<
  typeof CoreWorkspaceSourceChangesApplyParamsSchema
>;

export const CoreWorkspaceSourceChangesApplyResultSchema = openResult({
  workspaceId: slug,
  worktreeId: slug,
  branchName: z.string().min(1).max(512),
  createdWorktree: z.boolean(),
  localRepoBindingsUpdated: z.boolean().optional(),
});
export type CoreWorkspaceSourceChangesApplyResult = z.output<
  typeof CoreWorkspaceSourceChangesApplyResultSchema
>;

export const CoreWorkspaceSourceChangesApplyErrorSchema =
  workspaceLifecycleError;

const resourceKind = z.enum([
  'workspace',
  'worktree',
  'chat',
  'turn',
  'plan',
  'pipeline_execution',
  'agent_session',
  'artifact',
  'archive',
  'review',
]);
const movedResources = z.array(
  z.strictObject({
    kind: resourceKind,
    id: opaqueId,
    revision: revision.optional(),
    digest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  }),
);
const operationState = z.strictObject({
  operationId: opaqueId,
  state: z.enum([
    'queued',
    'running',
    'waiting',
    'succeeded',
    'failed',
    'cancelled',
  ]),
});

export const CoreWorkspaceCompositionCombineOptionParamsSchema = z.strictObject(
  {
    optionId: opaqueId,
    expectedRevision: revision,
    moveChats: z.boolean(),
    _meta: keyedMeta,
  },
);

export const CORE_WORKSPACE_COMPOSITION_COMBINE_MAX_ADDED = 8;

export const CoreWorkspaceCompositionCombineWorktreeParamsSchema =
  z.strictObject({
    worktreeId: opaqueId,
    addWorkspaceIds: z
      .array(opaqueId)
      .min(1)
      .max(CORE_WORKSPACE_COMPOSITION_COMBINE_MAX_ADDED),
    expectedRevision: revision,
    moveChats: z.boolean(),
    _meta: keyedMeta,
  });

export const CoreWorkspaceCompositionCombineParamsSchema = z.union([
  CoreWorkspaceCompositionCombineOptionParamsSchema,
  CoreWorkspaceCompositionCombineWorktreeParamsSchema,
]);
export type CoreWorkspaceCompositionCombineParams = z.output<
  typeof CoreWorkspaceCompositionCombineParamsSchema
>;

export const CoreWorkspaceCompositionCombineResultSchema = z.strictObject({
  workspaceId: opaqueId,
  worktreeId: opaqueId,
  movedResources,
  operation: operationState,
  warnings: z.array(warning),
});
export type CoreWorkspaceCompositionCombineResult = z.output<
  typeof CoreWorkspaceCompositionCombineResultSchema
>;

export const CoreWorkspaceCompositionRetryParamsSchema = z.strictObject({
  operationId: opaqueId,
  _meta: keyedMeta,
});
export type CoreWorkspaceCompositionRetryParams = z.output<
  typeof CoreWorkspaceCompositionRetryParamsSchema
>;

export const CoreWorkspaceCompositionSplitParamsSchema = z.strictObject({
  previewId: opaqueId,
  expectedWorkspaceRevision: revision,
  approvedDestructiveItems: z
    .array(warning)
    .max(CORE_WORKSPACE_DESTRUCTIVE_APPROVALS_MAX_ITEMS),
  _meta: keyedMeta,
});
export type CoreWorkspaceCompositionSplitParams = z.output<
  typeof CoreWorkspaceCompositionSplitParamsSchema
>;

export const CoreWorkspaceCompositionSplitResultSchema = z.strictObject({
  workspaceIds: z.array(opaqueId),
  movedResources,
  operation: operationState,
  warnings: z.array(warning),
});
export type CoreWorkspaceCompositionSplitResult = z.output<
  typeof CoreWorkspaceCompositionSplitResultSchema
>;

export const CoreWorkspaceCompositionPromoteParamsSchema = z.strictObject({
  workspaceId: opaqueId,
  expectedRevision: revision,
  name: z.string().min(1).max(512),
  _meta: keyedMeta,
});
export type CoreWorkspaceCompositionPromoteParams = z.output<
  typeof CoreWorkspaceCompositionPromoteParamsSchema
>;

export const CoreWorkspaceCompositionPromoteResultSchema = z.strictObject({
  workspaceId: opaqueId,
  revision: revision.optional(),
  operation: operationState,
});
export type CoreWorkspaceCompositionPromoteResult = z.output<
  typeof CoreWorkspaceCompositionPromoteResultSchema
>;

export const CoreWorkspaceCompositionErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.workspace.notFound',
        'core.workspace.invalidState',
        'core.workspace.revisionConflict',
        ...WORKSPACE_KEYED,
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

const WORKSPACE_ROOT_REPO_ID = '__workspace_root__';

export const CoreWorktreeBranchRenameParamsSchema = z.strictObject({
  workspaceId: slug,
  worktreeId: slug,
  repoId: z.union([slug, z.literal(WORKSPACE_ROOT_REPO_ID)]).optional(),
  branchName: z.string().min(1).max(512),
  expectedRevision: revision.optional(),
  _meta: keyedMeta,
});
export type CoreWorktreeBranchRenameParams = z.output<
  typeof CoreWorktreeBranchRenameParamsSchema
>;

export const CoreWorktreeBranchRenameResultSchema = openResult({
  workspaceId: slug,
  worktreeId: slug,
  branchName: z.string().min(1).max(512),
});
export type CoreWorktreeBranchRenameResult = z.output<
  typeof CoreWorktreeBranchRenameResultSchema
>;

export const CoreWorktreeBranchRenameErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.worktree.readOnly',
        'core.worktree.notFound',
        'core.worktree.invalidState',
        'core.worktree.revisionConflict',
        'core.worktree.idempotencyKeyReused',
        'core.worktree.requestInProgress',
        'core.worktree.recoveryRequired',
        'core.worktree.outcomeExpired',
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const CoreWorktreeRepairParamsSchema = z.strictObject({
  workspaceId: slug,
  worktreeId: slug,
  branchName: z.string().min(1).max(512),
  existingBranch: z.string().min(1).max(512).optional(),
  restoreClaudeMd: z.boolean().optional(),
  trackedRepoBaseBranches: boundedRecord(
    z.record(slug, z.string().min(1).max(512)),
    CORE_WORKTREE_TRACKED_REPO_BRANCHES_MAX,
  ).optional(),
  _meta: keyedMeta,
});
export type CoreWorktreeRepairParams = z.output<
  typeof CoreWorktreeRepairParamsSchema
>;

export const CoreWorktreeRepairResultSchema = openResult({
  workspaceId: slug,
  worktreeId: slug,
  branchName: z.string().min(1).max(512),
  createdAt: z.string().min(1).optional(),
  completedBranchName: z.string().min(1).max(512).optional(),
});
export type CoreWorktreeRepairResult = z.output<
  typeof CoreWorktreeRepairResultSchema
>;

export const CoreWorktreeRepairErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'core.worktree.readOnly',
      'core.worktree.notFound',
      'core.worktree.configurationUnavailable',
      'core.worktree.invalidState',
      'core.worktree.originUnchecked',
      'core.worktree.idempotencyKeyReused',
      'core.worktree.requestInProgress',
      'core.worktree.recoveryRequired',
      'core.worktree.outcomeExpired',
    ])
    .optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

const lifecycle = {
  plane: 'core',
  version: 1,
  placement: 'core-only',
  idempotency: 'keyed',
} as const;

export const CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.sourceRepo.initialize': defineCanopyInstruction({
      ...lifecycle,
      domain: 'workspace',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceSourceRepoInitializeParamsSchema,
      result: CoreWorkspaceSourceRepoInitializeResultSchema,
      error: CoreWorkspaceSourceRepoInitializeErrorSchema,
    }),
    'core.workspace.type.convert': defineCanopyInstruction({
      ...lifecycle,
      domain: 'workspace',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceTypeConvertParamsSchema,
      result: CoreWorkspaceTypeConvertResultSchema,
      error: CoreWorkspaceTypeConvertErrorSchema,
    }),
    'core.workspace.sourceChanges.apply': defineCanopyInstruction({
      ...lifecycle,
      domain: 'workspace',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceSourceChangesApplyParamsSchema,
      result: CoreWorkspaceSourceChangesApplyResultSchema,
      error: CoreWorkspaceSourceChangesApplyErrorSchema,
    }),
    'core.workspace.composition.combine': defineCanopyInstruction({
      ...lifecycle,
      domain: 'workspace',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceCompositionCombineParamsSchema,
      result: CoreWorkspaceCompositionCombineResultSchema,
      error: CoreWorkspaceCompositionErrorSchema,
    }),
    'core.workspace.composition.split': defineCanopyInstruction({
      ...lifecycle,
      domain: 'workspace',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceCompositionSplitParamsSchema,
      result: CoreWorkspaceCompositionSplitResultSchema,
      error: CoreWorkspaceCompositionErrorSchema,
    }),
    'core.workspace.composition.retry': defineCanopyInstruction({
      ...lifecycle,
      domain: 'workspace',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceCompositionRetryParamsSchema,
      result: CoreWorkspaceCompositionCombineResultSchema,
      error: CoreWorkspaceCompositionErrorSchema,
    }),
    'core.workspace.composition.promote': defineCanopyInstruction({
      ...lifecycle,
      domain: 'workspace',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceCompositionPromoteParamsSchema,
      result: CoreWorkspaceCompositionPromoteResultSchema,
      error: CoreWorkspaceCompositionErrorSchema,
    }),
    'core.worktree.branch.rename': defineCanopyInstruction({
      ...lifecycle,
      domain: 'worktree',
      requiredGrants: ['core.worktree.write'],
      params: CoreWorktreeBranchRenameParamsSchema,
      result: CoreWorktreeBranchRenameResultSchema,
      error: CoreWorktreeBranchRenameErrorSchema,
    }),
  });

export const CORE_WORKTREE_REPAIR_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.worktree.repair': defineCanopyInstruction({
      ...lifecycle,
      domain: 'worktree',
      requiredGrants: ['core.worktree.write'],
      params: CoreWorktreeRepairParamsSchema,
      result: CoreWorktreeRepairResultSchema,
      error: CoreWorktreeRepairErrorSchema,
    }),
  });
