import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyUnkeyedInstructionRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

/*
 * Pull request split workflow coordination and lockdown operations on
 * core-daemon (CAN-9912 L6 rows: github:split-lock-state,
 * github:split-pr-cancel, github:split-pr-discard, github:split-workflow-exit,
 * github:split-workflow-start, github:split-workflow-approve).
 *
 * Restricted to the launching desktop's proven peer: windows, remote control
 * bridges, CLI clients and unproven peers never hold these grants. No host
 * filesystem paths, tokens or credentials cross this wire boundary.
 */

/** Only the launching desktop's proven peer holds these grants. */
export const CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS = {
  read: 'core.pullRequest.splitWorkflow.read',
  write: 'core.pullRequest.splitWorkflow.write',
} as const;

const ID = z.string().min(1).max(512);
const TEXT = z.string().max(4_096);
const BRANCH = z.string().max(1_024);
const PR_NUMBER = z.number().int().nonnegative().max(2_147_483_647);
const LIST_BOUND = 10_000;

export const CorePullRequestSplitWorkflowModeSchema = z.enum([
  'plan',
  'resume',
  'review',
]);
export type CorePullRequestSplitWorkflowMode = z.output<
  typeof CorePullRequestSplitWorkflowModeSchema
>;

export const CorePullRequestSplitWorkflowPhaseSchema = z.enum([
  'preparing',
  'ready',
  'running',
]);
export type CorePullRequestSplitWorkflowPhase = z.output<
  typeof CorePullRequestSplitWorkflowPhaseSchema
>;

export const CorePullRequestSplitWorkflowBlockerKindSchema = z.enum([
  'active-chat',
  'running-pipeline',
  'active-git-action',
]);
export type CorePullRequestSplitWorkflowBlockerKind = z.output<
  typeof CorePullRequestSplitWorkflowBlockerKindSchema
>;

export const CorePullRequestSplitExecutionStatusSchema = z.enum([
  'running',
  'cancelling',
]);
export type CorePullRequestSplitExecutionStatus = z.output<
  typeof CorePullRequestSplitExecutionStatusSchema
>;

export const CorePullRequestSplitLockEntrySchema = z.strictObject({
  workspaceId: ID,
  worktreeId: ID,
  executing: z.boolean(),
  runId: ID.nullable(),
  acquisitionId: ID.nullable(),
  executionAcquisitionId: ID.nullable(),
});
export type CorePullRequestSplitLockEntry = z.output<
  typeof CorePullRequestSplitLockEntrySchema
>;

export const CorePullRequestSplitExecutionEntrySchema = z.strictObject({
  workspaceId: ID,
  worktreeId: ID,
  runId: ID,
  status: CorePullRequestSplitExecutionStatusSchema,
  acquisitionId: ID.nullable(),
});
export type CorePullRequestSplitExecutionEntry = z.output<
  typeof CorePullRequestSplitExecutionEntrySchema
>;

export const CorePullRequestSplitLockStateGetParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CorePullRequestSplitLockStateGetParams = z.output<
  typeof CorePullRequestSplitLockStateGetParamsSchema
>;

export const CorePullRequestSplitLockStateGetResultSchema = z.strictObject({
  locked: z.array(CorePullRequestSplitLockEntrySchema).max(LIST_BOUND),
  activeExecutions: z
    .array(CorePullRequestSplitExecutionEntrySchema)
    .max(LIST_BOUND),
});
export type CorePullRequestSplitLockStateGetResult = z.output<
  typeof CorePullRequestSplitLockStateGetResultSchema
>;

export const CorePullRequestSplitWorkflowHostBlockersSchema = z.strictObject({
  activeChat: z.boolean().optional(),
  activeGitAction: z.boolean().optional(),
});
export type CorePullRequestSplitWorkflowHostBlockers = z.output<
  typeof CorePullRequestSplitWorkflowHostBlockersSchema
>;

export const CorePullRequestSplitWorkflowStartParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  mode: CorePullRequestSplitWorkflowModeSchema.optional(),
  hostBlockers: CorePullRequestSplitWorkflowHostBlockersSchema.optional(),
  /**
   * Caller-owned acquisition identifier for idempotent replay, ownership-scoped
   * reconciliation via `lockState.get`, and acknowledged abandonment release.
   */
  acquisitionId: ID.optional(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CorePullRequestSplitWorkflowStartParams = z.output<
  typeof CorePullRequestSplitWorkflowStartParamsSchema
>;

export const CorePullRequestSplitWorkflowStartResultSchema = z.strictObject({
  mode: CorePullRequestSplitWorkflowModeSchema,
  locked: z.literal(true),
  phase: CorePullRequestSplitWorkflowPhaseSchema,
  executing: z.boolean(),
  runId: ID.nullable(),
  statusMessage: TEXT,
});
export type CorePullRequestSplitWorkflowStartResult = z.output<
  typeof CorePullRequestSplitWorkflowStartResultSchema
>;

export const CorePullRequestSplitWorkflowApproveParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  operation: TEXT.optional(),
  /**
   * Caller-owned acquisition identifier for idempotent replay, ownership-scoped
   * reconciliation via `lockState.get`, and acknowledged abandonment release.
   */
  acquisitionId: ID.optional(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CorePullRequestSplitWorkflowApproveParams = z.output<
  typeof CorePullRequestSplitWorkflowApproveParamsSchema
>;

export const CorePullRequestSplitWorkflowApproveResultSchema = z.strictObject({
  runId: ID,
  phase: z.literal('running'),
  executing: z.literal(true),
  statusMessage: TEXT,
});
export type CorePullRequestSplitWorkflowApproveResult = z.output<
  typeof CorePullRequestSplitWorkflowApproveResultSchema
>;

export const CorePullRequestSplitWorkflowCancelParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  acquisitionId: ID.optional(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CorePullRequestSplitWorkflowCancelParams = z.output<
  typeof CorePullRequestSplitWorkflowCancelParamsSchema
>;

export const CorePullRequestSplitWorkflowCancelResultSchema = z.strictObject({
  cancelled: z.boolean(),
  runId: ID.nullable(),
});
export type CorePullRequestSplitWorkflowCancelResult = z.output<
  typeof CorePullRequestSplitWorkflowCancelResultSchema
>;

export const CorePullRequestSplitWorkflowExitParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  runId: ID.optional(),
  /**
   * Caller-owned acquisition identifier from `start` or `approve`. Lets an
   * abandoned caller that never received the reply release or settle ONLY its
   * own acquisition without disturbing another caller's lock or execution.
   */
  acquisitionId: ID.optional(),
  /**
   * True when the executor's settle path reports that `runId` has finished
   * unwinding, or when an abandoned `start`/`approve` caller confirms it never
   * started execution and releases its own acquisition by `acquisitionId`.
   * Omitting it (or `false`) requests cancellation while retaining the
   * execution reservation until settlement.
   */
  settled: z.boolean().optional(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CorePullRequestSplitWorkflowExitParams = z.output<
  typeof CorePullRequestSplitWorkflowExitParamsSchema
>;

export const CorePullRequestSplitWorkflowExitResultSchema = z.strictObject({
  exited: z.literal(true),
  releasedLock: z.boolean(),
  cancelledExecution: z.boolean(),
  settledExecution: z.boolean(),
});
export type CorePullRequestSplitWorkflowExitResult = z.output<
  typeof CorePullRequestSplitWorkflowExitResultSchema
>;

export const CorePullRequestSplitWorkflowDiscardParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CorePullRequestSplitWorkflowDiscardParams = z.output<
  typeof CorePullRequestSplitWorkflowDiscardParamsSchema
>;

export const CorePullRequestSplitWorkflowDiscardResultSchema = z.strictObject({
  branches: z.array(BRANCH).max(LIST_BOUND),
  prNumbers: z.array(PR_NUMBER).max(LIST_BOUND),
});
export type CorePullRequestSplitWorkflowDiscardResult = z.output<
  typeof CorePullRequestSplitWorkflowDiscardResultSchema
>;

const SPLIT_WORKFLOW_ERROR_SCHEMA = inherentOperationErrorSchema([
  'core.pullRequest.splitWorkflow.alreadyLocked',
  'core.pullRequest.splitWorkflow.notLocked',
  'core.pullRequest.splitWorkflow.executionInProgress',
  'core.pullRequest.splitWorkflow.blocked',
  'core.pullRequest.splitWorkflow.unavailable',
]);

export const CORE_PULL_REQUEST_SPLIT_WORKFLOW_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.pullRequest.splitWorkflow.lockState.get': defineCanopyQuery({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.read],
      params: CorePullRequestSplitLockStateGetParamsSchema,
      result: CorePullRequestSplitLockStateGetResultSchema,
      error: SPLIT_WORKFLOW_ERROR_SCHEMA,
    }),
  });

const splitSha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const contextText = z.string().max(4096).nullable();

export const CorePullRequestSplitInputsSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('refused'),
    code: z.enum([
      'multi_repo_unsupported',
      'no_open_pr',
      'fork_pr_unsupported',
      'head_out_of_sync',
      'base_not_ancestor',
    ]),
    message: TEXT,
  }),
  z.strictObject({
    status: z.literal('ok'),
    originalPr: z.strictObject({
      prNumber: PR_NUMBER,
      prUrl: TEXT,
      baseBranch: BRANCH,
      headBranch: BRANCH,
      headSha: splitSha,
    }),
    prTitle: TEXT,
    prBody: z.string().max(131072),
    baseSha: splitSha,
    patch: z.string().max(8 * 1024 * 1024),
    repoContext: z.strictObject({
      codeowners: contextText,
      prTemplate: contextText,
      contributing: contextText,
      claudeMd: contextText,
      buildTestHint: contextText,
    }),
  }),
]);
export type CorePullRequestSplitInputs = z.output<
  typeof CorePullRequestSplitInputsSchema
>;

export const CORE_PULL_REQUEST_SPLIT_WORKFLOW_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pullRequest.splitWorkflow.planInputs': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      // Refreshing origin can update local tracking refs.
      idempotency: 'none',
      requiredGrants: [CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write],
      params: z.strictObject({
        projectId: ID,
        worktreeId: ID,
        _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
      }),
      result: CorePullRequestSplitInputsSchema,
      error: SPLIT_WORKFLOW_ERROR_SCHEMA,
    }),
    'core.pullRequest.splitWorkflow.start': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write],
      params: CorePullRequestSplitWorkflowStartParamsSchema,
      result: CorePullRequestSplitWorkflowStartResultSchema,
      error: SPLIT_WORKFLOW_ERROR_SCHEMA,
    }),
    'core.pullRequest.splitWorkflow.approve': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write],
      params: CorePullRequestSplitWorkflowApproveParamsSchema,
      result: CorePullRequestSplitWorkflowApproveResultSchema,
      error: SPLIT_WORKFLOW_ERROR_SCHEMA,
    }),
    'core.pullRequest.splitWorkflow.cancel': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write],
      params: CorePullRequestSplitWorkflowCancelParamsSchema,
      result: CorePullRequestSplitWorkflowCancelResultSchema,
      error: SPLIT_WORKFLOW_ERROR_SCHEMA,
    }),
    'core.pullRequest.splitWorkflow.exit': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write],
      params: CorePullRequestSplitWorkflowExitParamsSchema,
      result: CorePullRequestSplitWorkflowExitResultSchema,
      error: SPLIT_WORKFLOW_ERROR_SCHEMA,
    }),
    'core.pullRequest.splitWorkflow.discard': defineCanopyInstruction({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write],
      params: CorePullRequestSplitWorkflowDiscardParamsSchema,
      result: CorePullRequestSplitWorkflowDiscardResultSchema,
      error: SPLIT_WORKFLOW_ERROR_SCHEMA,
    }),
  });
