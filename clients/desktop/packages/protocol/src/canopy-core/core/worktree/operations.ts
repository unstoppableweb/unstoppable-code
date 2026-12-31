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
  CanopyQueryRetryDirectiveSchema,
  canopyJsonValueSchemaWithin,
} from '../../errors';
import {
  CORE_SUMMARY_GRANTS,
  CoreSummaryInstructionErrorSchema,
  CoreSummaryOperationRefSchema,
} from '../summary/operations';

const id = z.string().min(1).max(512);
const branchName = z.string().min(1).max(512);

export const CORE_WORKTREE_BASE_BRANCH_GRANTS = {
  read: 'core.worktree.baseBranch.read',
} as const;

/** Desktop-peer-only: the listing names local checkout paths (CAN-9912). */
export const CORE_WORKTREE_REPO_ENTRIES_GRANTS = {
  read: 'core.worktree.repoEntries.read',
} as const;

/** More repositories than this is refused, never a partial list. */
export const CORE_WORKTREE_REPO_ENTRIES_MAX = 1024;

/** Matches WORKTREE_SUMMARY_BATCH_SIZE_LIMIT in desktop-shared. */
export const CORE_WORKTREE_SUMMARY_BATCH_MAX = 500;
export const CORE_WORKTREE_SUMMARY_HIGHLIGHTS_MAX = 256;
export const CORE_WORKTREE_SUMMARY_REPOS_MAX = 256;
export const CORE_WORKTREE_TRACKED_REPO_BRANCHES_MAX = 256;

export const CoreWorktreeRepoSummarySchema = z.strictObject({
  name: z.string().min(1).max(512),
  description: z.string().min(1).max(65_536),
});
export type CoreWorktreeRepoSummary = z.output<
  typeof CoreWorktreeRepoSummarySchema
>;

export const CoreWorktreeSummaryDataSchema = z.strictObject({
  title: z.string().min(1).max(4096),
  description: z.string().min(1).max(262_144),
  highlights: z
    .array(z.string().min(1).max(8192))
    .max(CORE_WORKTREE_SUMMARY_HIGHLIGHTS_MAX),
  repos: z
    .array(CoreWorktreeRepoSummarySchema)
    .max(CORE_WORKTREE_SUMMARY_REPOS_MAX)
    .optional(),
  generatedAt: z.string().max(128),
  turnCountAtGeneration: z.number().finite(),
  lastFullRefreshAt: z.string().max(128),
  lastFullRefreshTurnCount: z.number().finite(),
});
export type CoreWorktreeSummaryData = z.output<
  typeof CoreWorktreeSummaryDataSchema
>;

export const CoreWorktreeSummaryGetParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorktreeSummaryGetParams = z.output<
  typeof CoreWorktreeSummaryGetParamsSchema
>;

export const CoreWorktreeSummaryGetResultSchema = z.strictObject({
  summary: CoreWorktreeSummaryDataSchema.nullable(),
});
export type CoreWorktreeSummaryGetResult = z.output<
  typeof CoreWorktreeSummaryGetResultSchema
>;

export const CoreWorktreeSummaryBatchTargetSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
});

export const CoreWorktreeSummaryBatchGetParamsSchema = z.strictObject({
  worktrees: z
    .array(CoreWorktreeSummaryBatchTargetSchema)
    .max(CORE_WORKTREE_SUMMARY_BATCH_MAX),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorktreeSummaryBatchGetParams = z.output<
  typeof CoreWorktreeSummaryBatchGetParamsSchema
>;

export const CoreWorktreeSummaryBatchGetResultSchema = z.strictObject({
  summaries: boundedRecord(
    z.record(
      z.string().min(1).max(1025),
      CoreWorktreeSummaryDataSchema.nullable(),
    ),
    CORE_WORKTREE_SUMMARY_BATCH_MAX,
  ),
});
export type CoreWorktreeSummaryBatchGetResult = z.output<
  typeof CoreWorktreeSummaryBatchGetResultSchema
>;

export const CoreWorktreeBaseBranchGetParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  repoId: id.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorktreeBaseBranchGetParams = z.output<
  typeof CoreWorktreeBaseBranchGetParamsSchema
>;

export const CoreWorktreeBaseBranchGetResultSchema = z.strictObject({
  isMultiRepo: z.boolean(),
  trackedBaseBranch: branchName.nullable(),
  trackedRepoBaseBranches: boundedRecord(
    z.record(id, branchName),
    CORE_WORKTREE_TRACKED_REPO_BRANCHES_MAX,
  ),
  resolvedTrackedBranch: branchName.nullable(),
});
export type CoreWorktreeBaseBranchGetResult = z.output<
  typeof CoreWorktreeBaseBranchGetResultSchema
>;

export const CoreWorktreeRepoEntriesListParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorktreeRepoEntriesListParams = z.output<
  typeof CoreWorktreeRepoEntriesListParamsSchema
>;

export const CoreWorktreeRepoEntrySchema = z.strictObject({
  repoId: id,
  repoName: z.string().min(1).max(512),
  repoPath: z.string().min(1).max(4096),
});

export const CoreWorktreeRepoEntriesListResultSchema = z.strictObject({
  entries: z
    .array(CoreWorktreeRepoEntrySchema)
    .max(CORE_WORKTREE_REPO_ENTRIES_MAX),
});
export type CoreWorktreeRepoEntriesListResult = z.output<
  typeof CoreWorktreeRepoEntriesListResultSchema
>;

export const CoreWorktreeReadErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum(['core.worktree.notFound', 'core.worktree.invalidState'])
    .optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CORE_WORKTREE_EFFECTIVE_WORKTREES_MAX = 4096;
// A trigger's actions or a script, unbounded in canopy.json: the transport's
// message cap (CANOPY_MAX_MESSAGE_BYTES), so any value it can send fits.
export const CORE_WORKTREE_EFFECTIVE_VALUE_MAX_BYTES = 512 * 1024 * 1024;
const value = canopyJsonValueSchemaWithin(
  CORE_WORKTREE_EFFECTIVE_VALUE_MAX_BYTES,
);
const overrides = boundedRecord(z.record(id, value), 1024);
const scope = {
  effectiveScripts: overrides.optional(),
  effectiveHooks: overrides.optional(),
};

export const CoreWorktreeEffectiveGetParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeIds: z
    .array(id)
    .max(CORE_WORKTREE_EFFECTIVE_WORKTREES_MAX)
    .optional(),
  bindOrganizationHooks: z.boolean(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorktreeEffectiveGetParams = z.output<
  typeof CoreWorktreeEffectiveGetParamsSchema
>;

export const CoreWorktreeEffectiveGetResultSchema = z.strictObject({
  worktrees: boundedRecord(
    z.record(
      id,
      z.strictObject({
        ...scope,
        repos: boundedRecord(
          z.record(id, z.strictObject(scope)),
          256,
        ).optional(),
      }),
    ),
    CORE_WORKTREE_EFFECTIVE_WORKTREES_MAX,
  ),
});
export type CoreWorktreeEffectiveGetResult = z.output<
  typeof CoreWorktreeEffectiveGetResultSchema
>;

// Main, the only W5 writer, binds by its own read and asks again (CAN-9912).
export const CORE_WORKTREE_EFFECTIVE_BINDING_PENDING =
  'core.worktree.effective.bindingPending';

// CAN-9912: a Code workspace's readiness audit, as Electron main ran it.
const text = z.string().max(65_536);
export const CoreWorkspaceReadinessIssueSchema = z.strictObject({
  recovery: z
    .strictObject({
      workspaceId: id,
      worktreeId: id.optional(),
      operationId: id.optional(),
      phase: id,
      checkoutPath: text,
      repositoryPath: text,
      branchName: text,
    })
    .optional(),
  code: z.enum([
    'configure-scripts',
    'configure-hooks',
    'configure-agent-instructions',
    'recovery-required',
  ]),
  title: text,
  message: text,
  repoId: id.optional(),
  repoName: text,
  fixPrompt: text.nullable(),
});
export type CoreWorkspaceReadinessIssue = z.output<
  typeof CoreWorkspaceReadinessIssueSchema
>;
export const CoreWorkspaceReadinessGetParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id.optional(),
  /** Main's agent env selects a CLAUDE.md backend; only the fact crosses. */
  claudeCompatRequired: z.boolean(),
  bindOrganizationHooks: z.boolean(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorkspaceReadinessGetParams = z.output<
  typeof CoreWorkspaceReadinessGetParamsSchema
>;
export const CoreWorkspaceReadinessGetResultSchema = z.strictObject({
  issues: z.array(CoreWorkspaceReadinessIssueSchema).max(65_536),
  complete: z.boolean(),
});
export type CoreWorkspaceReadinessGetResult = z.output<
  typeof CoreWorkspaceReadinessGetResultSchema
>;

/** At most this many slash commands come back for one worktree (CAN-8398). */
export const CORE_WORKTREE_SLASH_COMMANDS_MAX = 4096;

export const CoreWorktreeSlashCommandsListParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorktreeSlashCommandsListParams = z.output<
  typeof CoreWorktreeSlashCommandsListParamsSchema
>;

/**
 * The slash commands a worktree's last provider discovery saved
 * (`editor:list-slash-commands`, CAN-8398). `discovered` is false when the
 * worktree has none saved; `providerType` is the provider discovery ran for.
 */
export const CoreWorktreeSlashCommandsListResultSchema = z.strictObject({
  discovered: z.boolean(),
  providerType: z.string().min(1).max(64).optional(),
  commands: z
    .array(
      z.strictObject({
        name: text,
        description: text.optional(),
        displayName: text.optional(),
        insertText: text.optional(),
      }),
    )
    .max(CORE_WORKTREE_SLASH_COMMANDS_MAX),
});
export type CoreWorktreeSlashCommandsListResult = z.output<
  typeof CoreWorktreeSlashCommandsListResultSchema
>;

/**
 * Daemon-served worktree read queries (CAN-9912). Kept in their own registry
 * so only the daemon composes handlers; desktop and web core dispatchers keep
 * their existing query maps unchanged.
 */
export const CORE_WORKTREE_READ_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.worktree.summary.get': defineCanopyQuery({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.worktree.read', CORE_SUMMARY_GRANTS.read],
      params: CoreWorktreeSummaryGetParamsSchema,
      result: CoreWorktreeSummaryGetResultSchema,
      error: CoreWorktreeReadErrorSchema,
    }),
    'core.worktree.summary.batchGet': defineCanopyQuery({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.worktree.read', CORE_SUMMARY_GRANTS.read],
      params: CoreWorktreeSummaryBatchGetParamsSchema,
      result: CoreWorktreeSummaryBatchGetResultSchema,
      error: CoreWorktreeReadErrorSchema,
    }),
    'core.worktree.baseBranch.get': defineCanopyQuery({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [
        'core.worktree.read',
        CORE_WORKTREE_BASE_BRANCH_GRANTS.read,
      ],
      params: CoreWorktreeBaseBranchGetParamsSchema,
      result: CoreWorktreeBaseBranchGetResultSchema,
      error: CoreWorktreeReadErrorSchema,
    }),
    'core.worktree.effective.get': defineCanopyQuery({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.worktree.read'],
      params: CoreWorktreeEffectiveGetParamsSchema,
      result: CoreWorktreeEffectiveGetResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum([CORE_WORKTREE_EFFECTIVE_BINDING_PENDING]).optional(),
        retry: CanopyQueryRetryDirectiveSchema,
      }),
    }),
    'core.workspace.readiness.get': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.worktree.read'],
      params: CoreWorkspaceReadinessGetParamsSchema,
      result: CoreWorkspaceReadinessGetResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum([CORE_WORKTREE_EFFECTIVE_BINDING_PENDING]).optional(),
        retry: CanopyQueryRetryDirectiveSchema,
      }),
    }),
    'core.worktree.repoEntries.list': defineCanopyQuery({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [
        'core.worktree.read',
        CORE_WORKTREE_REPO_ENTRIES_GRANTS.read,
      ],
      params: CoreWorktreeRepoEntriesListParamsSchema,
      result: CoreWorktreeRepoEntriesListResultSchema,
      error: CoreWorktreeReadErrorSchema,
    }),
    'core.worktree.slashCommands.list': defineCanopyQuery({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.worktree.read'],
      params: CoreWorktreeSlashCommandsListParamsSchema,
      result: CoreWorktreeSlashCommandsListResultSchema,
      error: CoreWorktreeReadErrorSchema,
    }),
  },
);

/**
 * Connection-local cancel notifications (`{ requestId }`) for in-flight
 * `core.summary.regenerate` and `core.worktree.summary.refresh` calls
 * (CAN-9910), so an aborted caller stops pre-commit admission while keeping
 * its lease and connection alive.
 */
export const CORE_SUMMARY_REGENERATE_CANCEL = 'core.summary.regenerate.cancel';
export const CORE_WORKTREE_SUMMARY_REFRESH_CANCEL =
  'core.worktree.summary.refresh.cancel';

export const CoreWorktreeSummaryRefreshParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  authorizationCheckId: id.optional(),
  _meta: CanopyRequestMetadataSchema.required({ idempotencyKey: true }),
});
export type CoreWorktreeSummaryRefreshParams = z.output<
  typeof CoreWorktreeSummaryRefreshParamsSchema
>;

export const CoreWorktreeSummaryScheduleParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  cadence: z.enum(['debounce', 'ledger']),
});
export type CoreWorktreeSummaryScheduleParams = z.output<
  typeof CoreWorktreeSummaryScheduleParamsSchema
>;

export const CoreWorktreeSummaryScheduleResultSchema = z.strictObject({
  scheduled: z.boolean(),
});
export type CoreWorktreeSummaryScheduleResult = z.output<
  typeof CoreWorktreeSummaryScheduleResultSchema
>;

export const CoreWorktreeSummaryCancelParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
});
export type CoreWorktreeSummaryCancelParams = z.output<
  typeof CoreWorktreeSummaryCancelParamsSchema
>;

export const CoreWorktreeSummaryCancelResultSchema = z.strictObject({
  cancelled: z.boolean(),
});
export type CoreWorktreeSummaryCancelResult = z.output<
  typeof CoreWorktreeSummaryCancelResultSchema
>;

/**
 * Worktree summary schedule controls on the core daemon (CAN-9910):
 * - `core.worktree.summary.refresh`: keyed manual full refresh without CAS,
 *   optionally re-checking a revocable paired-computer authorization at commit.
 * - `core.worktree.summary.schedule`: automatic incremental scheduling on the
 *   daemon's single schedule (preserving debounce and Ledger quiet cadence).
 * - `core.worktree.summary.cancel`: cancels queued and running summary work
 *   for a worktree during cleanup.
 */
export const CORE_WORKTREE_SUMMARY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.worktree.summary.refresh': defineCanopyInstruction({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_SUMMARY_GRANTS.write],
      params: CoreWorktreeSummaryRefreshParamsSchema,
      result: CoreSummaryOperationRefSchema,
      error: CoreSummaryInstructionErrorSchema,
    }),
    'core.worktree.summary.schedule': defineCanopyInstruction({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_SUMMARY_GRANTS.write],
      params: CoreWorktreeSummaryScheduleParamsSchema,
      result: CoreWorktreeSummaryScheduleResultSchema,
      error: CoreSummaryInstructionErrorSchema,
    }),
    'core.worktree.summary.cancel': defineCanopyInstruction({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_SUMMARY_GRANTS.write],
      params: CoreWorktreeSummaryCancelParamsSchema,
      result: CoreWorktreeSummaryCancelResultSchema,
      error: CoreSummaryInstructionErrorSchema,
    }),
  });
