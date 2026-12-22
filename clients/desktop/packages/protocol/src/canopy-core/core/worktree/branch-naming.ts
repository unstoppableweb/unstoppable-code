import { z } from 'zod';
import { THINKING_LEVELS } from '../../../thinking';
import { CanopyUnkeyedInstructionRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  WORKER_AGENT_HELPER_MODEL_MAX,
  WorkerAgentHelperUsageSchema,
} from '../../worker/agent-helpers';
import { WorkerAgentHostWorkOwnerSchema } from '../../worker/agent-host-requests';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../shared';

/*
 * `core.worktree.branchNaming.run` (CAN-9912 L6): runs automatic task branch
 * naming (`worktree:schedule-task-branch-naming`) on `core-daemon`. Restricted
 * to the launching desktop's proven peer.
 *
 * Portable boundary: carries workspace/worktree/chat/repo IDs, task text, and
 * optional preference overrides; never host paths, credentials, or Electron
 * handles. The daemon inspects worktree branches, deduplicates concurrent runs
 * per worktree, generates a sanitized branch name via its structured helper
 * host (`branch_naming`) or reuses an existing sibling branch in multi-repo
 * worktrees, checks local and remote conflicts, renames the checkout(s), and
 * commits the W5 worktree branch update.
 */

/** Only the launching desktop's proven peer holds it. */
export const CORE_WORKTREE_BRANCH_NAMING_GRANTS = {
  run: 'core.worktree.branchNaming.run',
} as const;

/** Request-scoped cancellation notification for `core.worktree.branchNaming.run`. */
export const CORE_WORKTREE_BRANCH_NAMING_RUN_CANCEL =
  'core.worktree.branchNaming.run.cancel';

export const CORE_WORKTREE_BRANCH_NAMING_ERROR_CODES = [
  'core.worktree.branchNaming.readOnlyScope',
  'core.worktree.branchNaming.unavailable',
  'core.worktree.branchNaming.renameFailed',
] as const;

const ID = z.string().min(1).max(512);
const MODEL = z.string().min(1).max(WORKER_AGENT_HELPER_MODEL_MAX);
const TASK_TEXT = z.string().min(1).max(262_144);
const INSTRUCTIONS = z.string().max(65_536);
const BRANCH_NAME = z.string().min(1).max(255);
const PREFIX = z.string().max(128);

export const CORE_WORKTREE_BRANCH_PREFIX_MODES = [
  'none',
  'github',
  'custom',
] as const;
export type CoreWorktreeBranchPrefixMode =
  (typeof CORE_WORKTREE_BRANCH_PREFIX_MODES)[number];

export const CORE_WORKTREE_BRANCH_NAMING_STATUSES = [
  'renamed',
  'skipped',
  'in_flight',
  'policy_blocked',
] as const;
export type CoreWorktreeBranchNamingStatus =
  (typeof CORE_WORKTREE_BRANCH_NAMING_STATUSES)[number];

export const CoreWorktreeBranchNamingRunParamsSchema = z.strictObject({
  workspaceId: ID,
  worktreeId: ID,
  chatId: ID.optional(),
  selectedRepoId: ID.optional(),
  text: TASK_TEXT,
  /** Optional explicit model override; defaults to daemon preferences. */
  model: MODEL.optional(),
  thinkingLevel: z.enum(THINKING_LEVELS).optional(),
  instructions: INSTRUCTIONS.optional(),
  branchNamePrefixMode: z.enum(CORE_WORKTREE_BRANCH_PREFIX_MODES).optional(),
  branchNameCustomPrefix: PREFIX.optional(),
  localMemoryEnabled: z.boolean().optional(),
  workOwner: WorkerAgentHostWorkOwnerSchema.nullable().optional(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CoreWorktreeBranchNamingRunParams = z.output<
  typeof CoreWorktreeBranchNamingRunParamsSchema
>;

export const CoreWorktreeBranchNamingRunResultSchema = z.strictObject({
  status: z.enum(CORE_WORKTREE_BRANCH_NAMING_STATUSES),
  branchName: BRANCH_NAME.optional(),
  renamedRepoIds: z.array(ID).max(256).optional(),
  usage: WorkerAgentHelperUsageSchema.optional(),
});
export type CoreWorktreeBranchNamingRunResult = z.output<
  typeof CoreWorktreeBranchNamingRunResultSchema
>;

export const CoreWorktreeBranchNamingErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_WORKTREE_BRANCH_NAMING_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const CORE_WORKTREE_BRANCH_NAMING_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.worktree.branchNaming.run': defineCanopyInstruction({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      // A model call + branch rename is never replayed automatically.
      idempotency: 'none',
      requiredGrants: [CORE_WORKTREE_BRANCH_NAMING_GRANTS.run],
      params: CoreWorktreeBranchNamingRunParamsSchema,
      result: CoreWorktreeBranchNamingRunResultSchema,
      error: CoreWorktreeBranchNamingErrorSchema,
    }),
  });
