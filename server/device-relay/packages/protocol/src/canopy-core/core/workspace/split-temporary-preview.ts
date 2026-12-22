import { z } from 'zod';
import { boundedRecord } from '../../bounded-record';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';

const CanopyIdentifierSchema = z.string().min(1).max(512);

/**
 * Dedicated desktop-peer-only grant for split-temporary destructive approval
 * minting and consumption (CAN-9912). Renderers, agents, MCP, CLI clients, and
 * unproven peers never hold this grant, preserving the invariant that only the
 * user's Split project dialog can authorize effective permanent deletion.
 */
export const CORE_WORKSPACE_SPLIT_TEMPORARY_GRANTS = {
  approveDestructive: 'core.workspace.splitTemporary.approveDestructive',
} as const;

export const CoreWorkspaceSplitTemporaryPreviewItemSummaryEntrySchema =
  z.strictObject({
    title: z.string().max(1024),
    archived: z.boolean().optional(),
  });

export const CoreWorkspaceSplitTemporaryPreviewItemSummarySchema =
  z.strictObject({
    count: z.number().int().min(0),
    entries: z.array(CoreWorkspaceSplitTemporaryPreviewItemSummaryEntrySchema),
  });

/**
 * Portable wire projection of one child repository in a temporary-workspace
 * split preview (CAN-9912). Host filesystem paths (`repoPath`) never cross the
 * wire; desktop projects `repoPath` locally from its workspace manifest.
 */
export const CoreWorkspaceSplitTemporaryPreviewRepoSchema = z.strictObject({
  repoId: CanopyIdentifierSchema,
  repoName: z.string().min(1).max(512),
  destinationWorkspaceId: CanopyIdentifierSchema.optional(),
  destinationWorkspaceName: z.string().min(1).max(512),
  removalMode: z.enum(['archive', 'delete']),
  chats: CoreWorkspaceSplitTemporaryPreviewItemSummarySchema,
  pipelines: CoreWorkspaceSplitTemporaryPreviewItemSummarySchema,
  plans: CoreWorkspaceSplitTemporaryPreviewItemSummarySchema,
});

export const CoreWorkspaceSplitTemporaryPreviewRootSchema = z.strictObject({
  present: z.boolean(),
  canArchive: z.boolean(),
  chats: CoreWorkspaceSplitTemporaryPreviewItemSummarySchema,
  pipelines: CoreWorkspaceSplitTemporaryPreviewItemSummarySchema,
  plans: CoreWorkspaceSplitTemporaryPreviewItemSummarySchema,
  attachments: CoreWorkspaceSplitTemporaryPreviewItemSummarySchema,
});

export const CoreWorkspaceSplitTemporaryPreviewParamsSchema = z.strictObject({
  workspaceId: CanopyIdentifierSchema,
  worktreeId: CanopyIdentifierSchema,
});

export const CoreWorkspaceSplitTemporaryPreviewResultSchema = z.strictObject({
  previewRevision: z.string().min(1).max(256),
  repos: z.array(CoreWorkspaceSplitTemporaryPreviewRepoSchema),
  root: CoreWorkspaceSplitTemporaryPreviewRootSchema,
});

export const CoreWorkspaceSplitTemporaryPreviewErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.workspace.invalidState',
        'core.workspace.notFound',
        'core.workspace.worktreeNotFound',
      ])
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export type CoreWorkspaceSplitTemporaryPreviewItemSummaryEntry = z.infer<
  typeof CoreWorkspaceSplitTemporaryPreviewItemSummaryEntrySchema
>;
export type CoreWorkspaceSplitTemporaryPreviewItemSummary = z.infer<
  typeof CoreWorkspaceSplitTemporaryPreviewItemSummarySchema
>;
export type CoreWorkspaceSplitTemporaryPreviewRepo = z.infer<
  typeof CoreWorkspaceSplitTemporaryPreviewRepoSchema
>;
export type CoreWorkspaceSplitTemporaryPreviewRoot = z.infer<
  typeof CoreWorkspaceSplitTemporaryPreviewRootSchema
>;
export type CoreWorkspaceSplitTemporaryPreviewParams = z.infer<
  typeof CoreWorkspaceSplitTemporaryPreviewParamsSchema
>;
export type CoreWorkspaceSplitTemporaryPreviewResult = z.infer<
  typeof CoreWorkspaceSplitTemporaryPreviewResultSchema
>;

export const CORE_WORKSPACE_SPLIT_TEMPORARY_PREVIEW_QUERY_DEFINITIONS = {
  'core.workspace.splitTemporary.preview': defineCanopyQuery({
    plane: 'core',
    domain: 'workspace',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.workspace.read'],
    params: CoreWorkspaceSplitTemporaryPreviewParamsSchema,
    result: CoreWorkspaceSplitTemporaryPreviewResultSchema,
    error: CoreWorkspaceSplitTemporaryPreviewErrorSchema,
  }),
} as const;

export const CoreWorkspaceSplitTemporarySelectionSchema = z.enum([
  'split',
  'remove',
]);
export const CoreWorkspaceSplitTemporaryRootActionSchema = z.enum([
  'archive',
  'delete',
]);

const MAX_SPLIT_REPOS = 256;

export const CoreWorkspaceSplitTemporarySelectionRecordSchema = boundedRecord(
  z.record(CanopyIdentifierSchema, CoreWorkspaceSplitTemporarySelectionSchema),
  MAX_SPLIT_REPOS,
);

export const CoreWorkspaceSplitTemporaryApproveDestructiveParamsSchema =
  z.strictObject({
    workspaceId: CanopyIdentifierSchema,
    worktreeId: CanopyIdentifierSchema,
    selections: CoreWorkspaceSplitTemporarySelectionRecordSchema,
    rootAction: CoreWorkspaceSplitTemporaryRootActionSchema.optional(),
    previewRevision: z.string().min(1).max(256),
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  });

export const CoreWorkspaceSplitTemporaryApproveDestructiveResultSchema =
  z.strictObject({
    approvalToken: z.string().min(1).max(256).nullable(),
  });

export const CoreWorkspaceSplitTemporaryApprovalPreviewRepoSchema =
  z.strictObject({
    repoId: CanopyIdentifierSchema,
    removalMode: z.enum(['archive', 'delete']),
    destinationWorkspaceId: CanopyIdentifierSchema.optional(),
  });

export const CoreWorkspaceSplitTemporaryApprovalPreviewRootSchema =
  z.strictObject({
    present: z.boolean(),
    canArchive: z.boolean(),
  });

export const CoreWorkspaceSplitTemporaryApprovalPreviewSchema = z.strictObject({
  previewRevision: z.string().min(1).max(256),
  root: CoreWorkspaceSplitTemporaryApprovalPreviewRootSchema,
  repos: z
    .array(CoreWorkspaceSplitTemporaryApprovalPreviewRepoSchema)
    .max(MAX_SPLIT_REPOS),
});

export const CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalParamsSchema =
  z.strictObject({
    workspaceId: CanopyIdentifierSchema,
    worktreeId: CanopyIdentifierSchema,
    selections: CoreWorkspaceSplitTemporarySelectionRecordSchema,
    rootAction: CoreWorkspaceSplitTemporaryRootActionSchema.optional(),
    previewRevision: z.string().min(1).max(256).optional(),
    destructiveApprovalToken: z.string().min(1).max(256).optional(),
    preview: CoreWorkspaceSplitTemporaryApprovalPreviewSchema,
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  });

export const CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalResultSchema =
  z.strictObject({
    consumed: z.boolean(),
  });

export const CoreWorkspaceSplitTemporaryApprovalErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.workspace.invalidState',
        'core.workspace.notFound',
        'core.workspace.worktreeNotFound',
        'core.workspace.splitDestructiveApprovalRequired',
      ])
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export type CoreWorkspaceSplitTemporarySelection = z.infer<
  typeof CoreWorkspaceSplitTemporarySelectionSchema
>;
export type CoreWorkspaceSplitTemporaryRootAction = z.infer<
  typeof CoreWorkspaceSplitTemporaryRootActionSchema
>;
export type CoreWorkspaceSplitTemporaryApproveDestructiveParams = z.infer<
  typeof CoreWorkspaceSplitTemporaryApproveDestructiveParamsSchema
>;
export type CoreWorkspaceSplitTemporaryApproveDestructiveResult = z.infer<
  typeof CoreWorkspaceSplitTemporaryApproveDestructiveResultSchema
>;
export type CoreWorkspaceSplitTemporaryApprovalPreviewRepo = z.infer<
  typeof CoreWorkspaceSplitTemporaryApprovalPreviewRepoSchema
>;
export type CoreWorkspaceSplitTemporaryApprovalPreviewRoot = z.infer<
  typeof CoreWorkspaceSplitTemporaryApprovalPreviewRootSchema
>;
export type CoreWorkspaceSplitTemporaryApprovalPreview = z.infer<
  typeof CoreWorkspaceSplitTemporaryApprovalPreviewSchema
>;
export type CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalParams =
  z.infer<
    typeof CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalParamsSchema
  >;
export type CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalResult =
  z.infer<
    typeof CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalResultSchema
  >;

export const CORE_WORKSPACE_SPLIT_TEMPORARY_APPROVAL_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.splitTemporary.approveDestructive': defineCanopyInstruction(
      {
        plane: 'core',
        domain: 'workspace',
        version: 1,
        placement: 'core-only',
        idempotency: 'none',
        requiredGrants: [
          CORE_WORKSPACE_SPLIT_TEMPORARY_GRANTS.approveDestructive,
        ],
        params: CoreWorkspaceSplitTemporaryApproveDestructiveParamsSchema,
        result: CoreWorkspaceSplitTemporaryApproveDestructiveResultSchema,
        error: CoreWorkspaceSplitTemporaryApprovalErrorSchema,
      },
    ),
    'core.workspace.splitTemporary.consumeDestructiveApproval':
      defineCanopyInstruction({
        plane: 'core',
        domain: 'workspace',
        version: 1,
        placement: 'core-only',
        idempotency: 'none',
        requiredGrants: [
          CORE_WORKSPACE_SPLIT_TEMPORARY_GRANTS.approveDestructive,
        ],
        params:
          CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalParamsSchema,
        result:
          CoreWorkspaceSplitTemporaryConsumeDestructiveApprovalResultSchema,
        error: CoreWorkspaceSplitTemporaryApprovalErrorSchema,
      }),
  });
