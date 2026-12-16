import { z } from 'zod';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CanopyJsonValueSchema } from '../../errors';
import { CoreWorktreeReadErrorSchema } from './operations';

const id = z.string().min(1).max(512);

export const CORE_WORKTREE_ACTIVITY_GRANTS = {
  read: 'core.worktree.activity.read',
} as const;

export const CORE_WORKTREE_ACTIVITY_ENTITIES_MAX = 2000;
export const CORE_WORKTREE_ACTIVITY_FILE_DIFF_TEXT_MAX_CHARS = 500_000;
export const CORE_WORKTREE_ACTIVITY_FILE_DIFF_IMAGE_URL_MAX_CHARS =
  6 * 1024 * 1024;
export const CORE_WORKTREE_ACTIVITY_WORKFLOW_PHASES_MAX = 200;
export const CORE_WORKTREE_ACTIVITY_WORKFLOW_AGENTS_MAX = 500;
/** The newest lines a workflow agent transcript read returns (CAN-9912). */
export const CORE_WORKTREE_ACTIVITY_WORKFLOW_TRANSCRIPT_LINES_MAX = 20_000;
/** The tail of a workflow agent transcript a read takes, in bytes. */
export const CORE_WORKTREE_ACTIVITY_WORKFLOW_TRANSCRIPT_BYTES_MAX =
  4 * 1024 * 1024;
/** The newest lines a background output tail read returns (CAN-8398). */
export const CORE_WORKTREE_ACTIVITY_FULL_OUTPUT_LINES_MAX = 5000;
/** The tail of a background output file a read takes, in bytes. */
export const CORE_WORKTREE_ACTIVITY_FULL_OUTPUT_BYTES_MAX = 1024 * 1024;

export const CoreWorktreeActivityFileDiffSourceSchema = z.enum([
  'uncommitted',
  'committed',
  'combined',
]);
export type CoreWorktreeActivityFileDiffSource = z.output<
  typeof CoreWorktreeActivityFileDiffSourceSchema
>;

export const CoreWorktreeActivityFileDiffImagePreviewSchema = z.strictObject({
  oldDataUrl: z
    .string()
    .max(CORE_WORKTREE_ACTIVITY_FILE_DIFF_IMAGE_URL_MAX_CHARS)
    .optional(),
  newDataUrl: z
    .string()
    .max(CORE_WORKTREE_ACTIVITY_FILE_DIFF_IMAGE_URL_MAX_CHARS)
    .optional(),
});
export type CoreWorktreeActivityFileDiffImagePreview = z.output<
  typeof CoreWorktreeActivityFileDiffImagePreviewSchema
>;

export const CoreWorktreeActivityFileDiffGetParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  repoId: id.optional(),
  filePath: z.string().min(1).max(4096),
  source: CoreWorktreeActivityFileDiffSourceSchema,
  baseBranch: z.string().min(1).max(512).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorktreeActivityFileDiffGetParams = z.output<
  typeof CoreWorktreeActivityFileDiffGetParamsSchema
>;

export const CoreWorktreeActivityTurnFileDiffGetParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  repoId: id.optional(),
  filePath: z.string().min(1).max(4096),
  startTree: z.string().regex(/^[0-9a-f]{40,64}$/),
  endTree: z.string().regex(/^[0-9a-f]{40,64}$/),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorktreeActivityTurnFileDiffGetParams = z.output<
  typeof CoreWorktreeActivityTurnFileDiffGetParamsSchema
>;

export const CoreWorktreeActivityFileDiffResultSchema = z.strictObject({
  oldValue: z.string().max(CORE_WORKTREE_ACTIVITY_FILE_DIFF_TEXT_MAX_CHARS),
  newValue: z.string().max(CORE_WORKTREE_ACTIVITY_FILE_DIFF_TEXT_MAX_CHARS),
  truncated: z.boolean(),
  binary: z.boolean(),
  imagePreview: CoreWorktreeActivityFileDiffImagePreviewSchema.optional(),
});
export type CoreWorktreeActivityFileDiffResult = z.output<
  typeof CoreWorktreeActivityFileDiffResultSchema
>;

export const CoreWorktreeActivityWorkflowPhaseSchema = z.strictObject({
  title: z.string().max(2048),
  detail: z.string().max(8192).optional(),
});
export type CoreWorktreeActivityWorkflowPhase = z.output<
  typeof CoreWorktreeActivityWorkflowPhaseSchema
>;

export const CoreWorktreeActivityWorkflowAgentSchema = z.strictObject({
  index: z.number(),
  label: z.string().max(2048),
  phaseIndex: z.number(),
  phaseTitle: z.string().max(2048),
  agentId: z.string().min(1).max(512),
  agentType: z.string().max(512),
  model: z.string().max(512).optional(),
  state: z.string().max(256),
  lastToolName: z.string().max(512).optional(),
  lastToolSummary: z.string().max(4096).optional(),
  promptPreview: z.string().max(8192).optional(),
  resultPreview: z.string().max(65_536).optional(),
  tokens: z.number().optional(),
  toolCalls: z.number().optional(),
  durationMs: z.number().optional(),
  startedAt: z.number().optional(),
  settledAt: z.number().optional(),
  error: z.string().max(65_536).optional(),
});
export type CoreWorktreeActivityWorkflowAgent = z.output<
  typeof CoreWorktreeActivityWorkflowAgentSchema
>;

export const CoreWorktreeActivityWorkflowRunStateSchema = z.strictObject({
  runId: z.string().min(1).max(512),
  taskId: z.string().max(512).optional(),
  status: z.string().max(256),
  workflowName: z.string().max(2048).optional(),
  summary: z.string().max(65_536).optional(),
  durationMs: z.number().optional(),
  agentCount: z.number().optional(),
  totalTokens: z.number().optional(),
  totalToolCalls: z.number().optional(),
  phases: z
    .array(CoreWorktreeActivityWorkflowPhaseSchema)
    .max(CORE_WORKTREE_ACTIVITY_WORKFLOW_PHASES_MAX),
  agents: z
    .array(CoreWorktreeActivityWorkflowAgentSchema)
    .max(CORE_WORKTREE_ACTIVITY_WORKFLOW_AGENTS_MAX),
  result: z.string().max(262_144).optional(),
  startedAt: z.number().optional(),
  lastActivityAt: z.number().optional(),
});
export type CoreWorktreeActivityWorkflowRunState = z.output<
  typeof CoreWorktreeActivityWorkflowRunStateSchema
>;

export const CoreWorktreeActivityWorkflowRunReadParamsSchema = z.strictObject({
  transcriptDir: z.string().min(1).max(4096),
  runId: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
    .max(512),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorktreeActivityWorkflowRunReadParams = z.output<
  typeof CoreWorktreeActivityWorkflowRunReadParamsSchema
>;

export const CoreWorktreeActivityWorkflowRunReadResultSchema = z.strictObject({
  run: CoreWorktreeActivityWorkflowRunStateSchema.nullable(),
});
export type CoreWorktreeActivityWorkflowRunReadResult = z.output<
  typeof CoreWorktreeActivityWorkflowRunReadResultSchema
>;

export const CoreWorktreeActivityWorkflowAgentTranscriptReadParamsSchema =
  z.strictObject({
    transcriptDir: z.string().min(1).max(4096),
    agentId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,128}$/)
      .max(128),
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  });
export type CoreWorktreeActivityWorkflowAgentTranscriptReadParams = z.output<
  typeof CoreWorktreeActivityWorkflowAgentTranscriptReadParamsSchema
>;

/**
 * The newest lines of one workflow agent's transcript (CAN-9912), as
 * `activity:read-workflow-agent-transcript` answers it. `truncated` when
 * earlier lines were left out; `initialPrompt` is the first user message.
 */
export const CoreWorktreeActivityWorkflowAgentTranscriptReadResultSchema =
  z.strictObject({
    lines: z
      .array(
        z.string().max(CORE_WORKTREE_ACTIVITY_WORKFLOW_TRANSCRIPT_BYTES_MAX),
      )
      .max(CORE_WORKTREE_ACTIVITY_WORKFLOW_TRANSCRIPT_LINES_MAX),
    truncated: z.boolean(),
    initialPrompt: z.string().max(65_536).optional(),
  });
export type CoreWorktreeActivityWorkflowAgentTranscriptReadResult = z.output<
  typeof CoreWorktreeActivityWorkflowAgentTranscriptReadResultSchema
>;

/**
 * A background task's output file, by the path its provider wrote
 * (`activity:read-full-output`, CAN-8398). The daemon reads it only under
 * its own temp folders; the path carries no other authority.
 */
export const CoreWorktreeActivityFullOutputReadParamsSchema = z.strictObject({
  outputFile: z.string().min(1).max(4096),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorktreeActivityFullOutputReadParams = z.output<
  typeof CoreWorktreeActivityFullOutputReadParamsSchema
>;

/** The newest lines of the file; `truncated` when earlier ones were left out. */
export const CoreWorktreeActivityFullOutputReadResultSchema = z.strictObject({
  lines: z
    .array(z.string().max(CORE_WORKTREE_ACTIVITY_FULL_OUTPUT_BYTES_MAX))
    .max(CORE_WORKTREE_ACTIVITY_FULL_OUTPUT_LINES_MAX),
  truncated: z.boolean(),
});
export type CoreWorktreeActivityFullOutputReadResult = z.output<
  typeof CoreWorktreeActivityFullOutputReadResultSchema
>;

export const CoreWorktreeActivityEntityTypeSchema = z.enum([
  'plan',
  'script_descriptor',
  'script_run',
  'hook_descriptor',
  'hook_run',
  'pipeline',
  'pipeline_run',
  'worktree_summary',
]);
export type CoreWorktreeActivityEntityType = z.output<
  typeof CoreWorktreeActivityEntityTypeSchema
>;

export const CoreWorktreeActivityEntitySchema = z.strictObject({
  entityType: CoreWorktreeActivityEntityTypeSchema,
  localId: z.string().min(1).max(1024),
  parentLocalId: z.string().min(1).max(1024).optional(),
  payload: CanopyJsonValueSchema,
});
export type CoreWorktreeActivityEntity = z.output<
  typeof CoreWorktreeActivityEntitySchema
>;

export const CoreWorktreeActivityEntitiesListParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  /**
   * Optional host hint indicating whether Electron main currently has an
   * in-flight summary regeneration for this worktree; defaults to false.
   */
  summaryGenerating: z.boolean().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorktreeActivityEntitiesListParams = z.output<
  typeof CoreWorktreeActivityEntitiesListParamsSchema
>;

export const CoreWorktreeActivityEntitiesListResultSchema = z.strictObject({
  entities: z
    .array(CoreWorktreeActivityEntitySchema)
    .max(CORE_WORKTREE_ACTIVITY_ENTITIES_MAX),
});
export type CoreWorktreeActivityEntitiesListResult = z.output<
  typeof CoreWorktreeActivityEntitiesListResultSchema
>;

/**
 * Daemon-served worktree activity entities query (CAN-9912). Kept in its own
 * registry so only the daemon composes its handler; desktop and web core
 * dispatchers keep their existing query maps unchanged.
 */
export const CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.worktree.activityEntities.list': defineCanopyQuery({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [
        'core.worktree.read',
        CORE_WORKTREE_ACTIVITY_GRANTS.read,
      ],
      params: CoreWorktreeActivityEntitiesListParamsSchema,
      result: CoreWorktreeActivityEntitiesListResultSchema,
      error: CoreWorktreeReadErrorSchema,
    }),
    'core.worktree.activityFileDiff.get': defineCanopyQuery({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [
        'core.worktree.read',
        CORE_WORKTREE_ACTIVITY_GRANTS.read,
      ],
      params: CoreWorktreeActivityFileDiffGetParamsSchema,
      result: CoreWorktreeActivityFileDiffResultSchema,
      error: CoreWorktreeReadErrorSchema,
    }),
    'core.worktree.activityTurnFileDiff.get': defineCanopyQuery({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [
        'core.worktree.read',
        CORE_WORKTREE_ACTIVITY_GRANTS.read,
      ],
      params: CoreWorktreeActivityTurnFileDiffGetParamsSchema,
      result: CoreWorktreeActivityFileDiffResultSchema,
      error: CoreWorktreeReadErrorSchema,
    }),
    'core.worktree.activityWorkflowRun.read': defineCanopyQuery({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [
        'core.worktree.read',
        CORE_WORKTREE_ACTIVITY_GRANTS.read,
      ],
      params: CoreWorktreeActivityWorkflowRunReadParamsSchema,
      result: CoreWorktreeActivityWorkflowRunReadResultSchema,
      error: CoreWorktreeReadErrorSchema,
    }),
    'core.worktree.activityWorkflowAgentTranscript.read': defineCanopyQuery({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [
        'core.worktree.read',
        CORE_WORKTREE_ACTIVITY_GRANTS.read,
      ],
      params: CoreWorktreeActivityWorkflowAgentTranscriptReadParamsSchema,
      result: CoreWorktreeActivityWorkflowAgentTranscriptReadResultSchema,
      error: CoreWorktreeReadErrorSchema,
    }),
    'core.worktree.activityFullOutput.read': defineCanopyQuery({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [
        'core.worktree.read',
        CORE_WORKTREE_ACTIVITY_GRANTS.read,
      ],
      params: CoreWorktreeActivityFullOutputReadParamsSchema,
      result: CoreWorktreeActivityFullOutputReadResultSchema,
      error: CoreWorktreeReadErrorSchema,
    }),
  });
