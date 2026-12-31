import { z } from 'zod';

import {
  API_PIPELINE_TRIGGER_TYPES,
  PIPELINE_EXECUTION_SCOPES,
  PIPELINE_SHARE_SCOPES,
} from '../../../pipelines';
import { THINKING_LEVELS } from '../../../thinking';
import { CanopyQueryRequestMetadataSchema } from '../../common';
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
import { OPERATION_LEDGER_GRANTS } from '../operationLedger/registry';
import { PipelineDefinitionKeyedRequestMetadataSchema } from './schemas';

/*
 * `core.pipeline.execution.*`, `core.pipeline.history.get`, and
 * `core.pipeline.worktree.*` (CAN-3166 S4): local pipeline execution reads,
 * hide/unhide light write, step log & report reads, queued hook pipeline
 * listing, workflow history, and worktree-scoped pipeline/execution reads
 * served by the core daemon over the shared data root.
 *
 * Uses narrow `core.pipeline.execution.read` / `.write` grants so daemon
 * peer admission stays disjoint from `core.pipeline.definition.*` grants.
 */

export const PIPELINE_EXECUTION_GRANTS = {
  read: 'core.pipeline.execution.read',
  write: 'core.pipeline.execution.write',
} as const;

const id = z.string().min(1).max(512);
const relativePath = z.string().min(1).max(2048);

export const CORE_PIPELINE_EXECUTION_LIST_MAX_LIMIT = 10_000;
export const CORE_PIPELINE_WORKTREE_EXECUTION_LIST_DEFAULT_LIMIT = 20;
export const CORE_PIPELINE_WORKTREE_EXECUTION_LIST_MAX_LIMIT = 100;

export const CORE_PIPELINE_EXECUTION_QUERY_ERROR_CODES = [
  'core.pipeline.executionNotFound',
  'core.pipeline.reportNotFound',
  'core.pipeline.invalidReportPath',
  'core.pipeline.invalidLogPath',
  'core.pipeline.worktreeNotFound',
  'core.pipeline.definitionNotFound',
  'core.pipeline.sourceUnavailable',
] as const;

export type CorePipelineExecutionQueryErrorCode =
  (typeof CORE_PIPELINE_EXECUTION_QUERY_ERROR_CODES)[number];

export const CORE_PIPELINE_EXECUTION_INSTRUCTION_ERROR_CODES = [
  'core.pipeline.executionNotFound',
  'core.pipeline.executionWriteRefused',
  'core.pipeline.executionOwnedElsewhere',
] as const;

export type CorePipelineExecutionInstructionErrorCode =
  (typeof CORE_PIPELINE_EXECUTION_INSTRUCTION_ERROR_CODES)[number];

export const CorePipelineExecutionQueryErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_PIPELINE_EXECUTION_QUERY_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const CorePipelineExecutionInstructionErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_PIPELINE_EXECUTION_INSTRUCTION_ERROR_CODES).optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

const executionStatus = z.enum([
  'pending',
  'running',
  'paused',
  'success',
  'failure',
  'cancelled',
]);

/** Serialized pipeline execution state as served by the core daemon. */
export const CorePipelineExecutionStateSchema = z.looseObject({
  id: z.string(),
  pipeline_id: z.string(),
  status: executionStatus,
  pipeline_snapshot: z.looseObject({}),
  version: z.number().int(),
  jobs: z.record(z.string(), z.looseObject({})),
  job_definitions: z.record(z.string(), z.looseObject({})),
  job_groups: z.record(z.string(), z.looseObject({})),
  started_at: z.string(),
});

/** Serialized execution summary as served by the core daemon. */
export const CorePipelineExecutionSummarySchema = z.looseObject({
  id: z.string(),
  pipeline_id: z.string(),
  pipeline_name: z.string(),
  status: executionStatus,
  started_at: z.string(),
  cwd: z.string(),
});

const workflowHistoryActorSchema = z.looseObject({
  kind: z.string(),
});

const workflowHistoryEntrySchema = z.looseObject({
  change: z.string(),
  actor: workflowHistoryActorSchema,
  at: z.string(),
});

/** Serialized workflow history view as served by the core daemon. */
export const CorePipelineHistoryViewSchema = z.looseObject({
  pipelineId: z.string(),
  entries: z.array(workflowHistoryEntrySchema),
  dropped: z.number().int().min(0),
});

export const PIPELINE_ADVISOR_REPORT_LIMIT = 50;
const nonBlank = z.string().regex(/\S/);
const optionalText = nonBlank.optional().catch(undefined);
const text = z.string().catch('');
const count = z
  .number()
  .catch(0)
  .transform((n) => Math.max(0, Math.round(n)));
const strings = z
  .array(z.unknown())
  .catch([])
  .transform((values) =>
    values.filter(
      (value): value is string => typeof value === 'string' && !!value.trim(),
    ),
  );

const inefficiency = z.object({
  severity: z.enum(['info', 'warning', 'critical']).catch('info'),
  title: nonBlank,
  evidence: nonBlank,
  recommendation: optionalText,
  relatedJobId: optionalText,
  relatedStepId: optionalText,
});

const advisorReport = z.object({
  version: z.literal(1),
  reportId: nonBlank,
  executionId: id,
  kind: z.enum(['initial', 'periodic', 'final']),
  generatedAt: nonBlank,
  pipelineStatus: executionStatus,
  health: z.object({
    status: z
      .enum(['healthy', 'watch', 'degraded', 'blocked', 'complete', 'unknown'])
      .catch('unknown'),
    score: count.transform((n) => Math.min(n, 100)),
    summary: text,
    evidence: strings,
    blockers: strings,
  }),
  eta: z.object({
    status: z.enum(['available', 'unknown', 'complete']).catch('unknown'),
    expectedCompletionAt: optionalText,
    remainingSeconds: z
      .number()
      .transform((n) => Math.max(0, Math.round(n)))
      .optional()
      .catch(undefined),
    confidence: z.enum(['low', 'medium', 'high']).catch('low'),
    rationale: text,
  }),
  inefficiencies: z
    .array(inefficiency.optional().catch(undefined))
    .catch([])
    .transform((items) => items.filter((item) => item !== undefined)),
  summary: text,
  recommendations: strings,
});

// Project only portable fields, including inside reports. Stored paths never
// select files or cross the daemon boundary.
export const CorePipelineAdvisorSnapshotSchema = z.object({
  version: z.literal(1),
  executionId: id,
  provider: z.enum(['claude', 'codex']),
  model: nonBlank,
  thinkingLevel: z.enum(THINKING_LEVELS),
  sdkSessionId: optionalText,
  status: z.enum([
    'starting',
    'running',
    'waiting',
    'failed',
    'completed',
    'cancelled',
  ]),
  turnCount: count,
  backoffIndex: count,
  lastUpdatedAt: nonBlank,
  pipelineStartedAt: optionalText,
  startedAtFromState: z.literal(true).optional(),
  nextUpdateAt: optionalText,
  finalizedCompletedAt: optionalText,
  reports: z.array(advisorReport).max(PIPELINE_ADVISOR_REPORT_LIMIT),
  latestReport: advisorReport.optional(),
  lastError: z
    .object({
      message: nonBlank,
      at: nonBlank,
      retryable: z.boolean().catch(true),
      consecutiveFailures: count,
    })
    .optional()
    .catch(undefined),
});
export type CorePipelineAdvisorSnapshot = z.output<
  typeof CorePipelineAdvisorSnapshotSchema
>;

// The v1 writer and daemon reader repair legacy records identically. Report
// identity comes from the enclosing snapshot, including for old SDK output.
const storedReport = advisorReport
  .omit({ executionId: true })
  .optional()
  .catch(undefined);
const storedSnapshot = CorePipelineAdvisorSnapshotSchema.omit({
  startedAtFromState: true,
}).extend({
  executionId: nonBlank,
  executionDataDir: nonBlank,
  stateFilePath: nonBlank,
  reports: z.array(storedReport).catch([]),
  latestReport: storedReport,
});

export function normalizePipelineAdvisorSnapshot(
  value: unknown,
  expectedId?: string,
):
  | (CorePipelineAdvisorSnapshot & {
      executionDataDir: string;
      stateFilePath: string;
    })
  | null {
  const parsed = storedSnapshot.safeParse(value);
  if (!parsed.success) return null;
  const { executionId, reports, latestReport, ...rest } = parsed.data;
  if (expectedId !== undefined && executionId !== expectedId) return null;
  const history = reports
    .filter((report) => report !== undefined)
    .slice(-PIPELINE_ADVISOR_REPORT_LIMIT)
    .map((report) => ({ ...report, executionId }));
  const latest = latestReport
    ? { ...latestReport, executionId }
    : history[history.length - 1];
  return {
    ...rest,
    executionId,
    reports: history,
    ...(latest && { latestReport: latest }),
  };
}

export const CorePipelineAdvisorListParamsSchema = z.strictObject({
  executionIds: z
    .array(id)
    .max(CORE_PIPELINE_EXECUTION_LIST_MAX_LIMIT)
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CorePipelineAdvisorGetResultSchema = z.strictObject({
  snapshot: CorePipelineAdvisorSnapshotSchema.nullable(),
});
export const CorePipelineAdvisorListResultSchema = z.strictObject({
  snapshots: z.array(CorePipelineAdvisorSnapshotSchema),
});
export type CorePipelineAdvisorListParams = z.output<
  typeof CorePipelineAdvisorListParamsSchema
>;
export type CorePipelineAdvisorGetResult = z.output<
  typeof CorePipelineAdvisorGetResultSchema
>;
export type CorePipelineAdvisorListResult = z.output<
  typeof CorePipelineAdvisorListResultSchema
>;

export const CorePipelineExecutionGetParamsSchema = z.strictObject({
  executionId: id,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CorePipelineExecutionGetResultSchema = z.looseObject({
  execution: CorePipelineExecutionStateSchema.nullable(),
});

export const CorePipelineExecutionListParamsSchema = z.strictObject({
  projectId: id.optional(),
  worktreeId: id.optional(),
  pipelineId: id.optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(CORE_PIPELINE_EXECUTION_LIST_MAX_LIMIT)
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CorePipelineExecutionListResultSchema = z.looseObject({
  executions: z.array(CorePipelineExecutionSummarySchema),
});

export const CorePipelineExecutionSetHiddenParamsSchema = z.strictObject({
  executionId: id,
  hidden: z.boolean(),
  _meta: PipelineDefinitionKeyedRequestMetadataSchema,
});

export const CorePipelineExecutionSetHiddenResultSchema = z.looseObject({
  executionId: id,
  hidden: z.boolean(),
  execution: CorePipelineExecutionStateSchema,
});

export const CorePipelineExecutionReportKindSchema = z.enum(['text', 'json']);

export const CorePipelineExecutionReportReadParamsSchema = z.strictObject({
  executionId: id,
  kind: CorePipelineExecutionReportKindSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CorePipelineExecutionReportReadResultSchema = z.looseObject({
  executionId: id,
  kind: CorePipelineExecutionReportKindSchema,
  content: z.string(),
  /** Path relative to the executions root; never an absolute host path. */
  relativePath,
});

export const CorePipelineExecutionLogLocatorSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('relativePath'),
      relativePath,
    }),
    z.strictObject({
      kind: z.literal('step'),
      executionId: id,
      jobId: id,
      stepId: id,
      attempt: z.number().int().min(0).max(10_000).optional(),
      iteration: z.number().int().min(1).max(10_000).optional(),
      recovery: z.number().int().min(0).max(10_000).optional(),
    }),
  ],
);

export const CorePipelineExecutionLogReadParamsSchema = z.strictObject({
  locator: CorePipelineExecutionLogLocatorSchema,
  format: z.enum(['lines', 'text']).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CorePipelineExecutionLogReadResultSchema = z.looseObject({
  lines: z.array(z.string()),
  text: z.string().optional(),
  byteLength: z.number().int().min(0),
  generation: z.number().int().min(0).optional(),
});

export const CorePipelineExecutionQueuedListParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CorePipelineQueuedEntrySchema = z.looseObject({
  queueId: z.string(),
  executionId: z.string(),
  projectId: z.string(),
  worktreeId: z.string(),
  pipelineId: z.string(),
  pipelineName: z.string(),
  reason: z.literal('pipeline-concurrency'),
  reasonLabel: z.string(),
  enqueuedAt: z.string(),
  trigger_source: z.looseObject({}),
});

export const CorePipelineExecutionQueuedListResultSchema = z.looseObject({
  entries: z.array(CorePipelineQueuedEntrySchema),
});

export const CorePipelineHistoryGetParamsSchema = z.strictObject({
  pipelineId: id,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CorePipelineHistoryGetResultSchema = z.looseObject({
  history: CorePipelineHistoryViewSchema.nullable(),
});

export const CorePipelineWorktreeExecutionListParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  limit: z
    .number()
    .int()
    .min(1)
    .max(CORE_PIPELINE_WORKTREE_EXECUTION_LIST_MAX_LIMIT)
    .optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CorePipelineWorktreeExecutionListResultSchema = z.looseObject({
  executions: z.array(CorePipelineExecutionStateSchema),
  totalMatches: z.number().int().min(0),
  truncated: z.boolean(),
});

export const CorePipelineWorktreeExecutionGetParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  executionId: id,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CorePipelineWorktreeExecutionGetResultSchema = z.looseObject({
  execution: CorePipelineExecutionStateSchema.nullable(),
});

export const CorePipelineWorktreeListParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

/** Minimal bounded share-link metadata carried on worktree pipeline list rows. */
export const CorePipelineWorktreeShareLinkSchema = z.strictObject({
  accountId: id.optional(),
  remoteId: id,
  shareScope: z.enum(PIPELINE_SHARE_SCOPES),
});

export type CorePipelineWorktreeShareLink = z.output<
  typeof CorePipelineWorktreeShareLinkSchema
>;

/** A valid local-only (`workflow`) project definition that still shadows stored IDs. */
export const CorePipelineWorktreeLocalOnlyProjectSchema = z.strictObject({
  pipelineId: id,
  checkoutRelativePath: relativePath,
});

export type CorePipelineWorktreeLocalOnlyProject = z.output<
  typeof CorePipelineWorktreeLocalOnlyProjectSchema
>;

export const CorePipelineWorktreeListItemSchema = z.looseObject({
  pipelineId: id,
  name: z.string(),
  description: z.string(),
  icon: z.string(),
  filename: z.string(),
  source: z.enum(['bundled', 'user', 'project']),
  readonly: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Authoritative list/index trigger types when known. */
  triggerTypes: z
    .array(z.enum(API_PIPELINE_TRIGGER_TYPES))
    .max(API_PIPELINE_TRIGGER_TYPES.length)
    .optional(),
  /** Authoritative list/index step count when known. */
  stepCount: z.number().int().min(0).max(10_000).optional(),
  /** Authoritative list/index execution scopes when known. */
  scopes: z
    .array(z.enum(PIPELINE_EXECUTION_SCOPES))
    .min(1)
    .max(PIPELINE_EXECUTION_SCOPES.length)
    .optional(),
  /** Relative path within the checkout's pipelines folder for project pipelines. */
  relativeFilePath: relativePath.optional(),
  /** Relative path within the checkout root for project pipelines; never a host path. */
  checkoutRelativePath: relativePath.optional(),
  /** Bounded author-side cloud share link when present on the stored or project definition. */
  remote: CorePipelineWorktreeShareLinkSchema.optional(),
  /** True when a stored user pipeline is owned by a live automation. */
  ownedByAutomation: z.boolean().optional(),
  content: z.looseObject({}),
  document: z.string(),
});

export const CorePipelineWorktreeListResultSchema = z.looseObject({
  worktreeId: id.nullable(),
  pipelines: z.array(CorePipelineWorktreeListItemSchema),
  /**
   * True when the host resolved worktree scope authoritatively and completed
   * bounded project discovery with checkout-relative path provenance and no
   * truncation. Absent or false signals a partial or legacy catalog.
   */
  complete: z.boolean().optional(),
  /**
   * True when the host owned this checkout's project discovery but it was
   * partial: refused by checkout confinement or excluded descendant roots,
   * cut at its bounds, or failed mid-scan. Callers must not rescan the
   * checkout themselves and should present the list as truncated.
   */
  projectDiscoveryPartial: z.literal(true).optional(),
  /**
   * Stored definitions shadowed by a project definition of the same ID,
   * retained so callers that filter project definitions by resource context
   * can restore an eligible stored definition if its shadowing project row is
   * excluded.
   */
  shadowedStoredPipelines: z
    .array(CorePipelineWorktreeListItemSchema)
    .optional(),
  /**
   * Valid project definitions with only local triggers (`workflow`), carried
   * so callers can apply resource-context authorization and let authorized
   * local-only project definitions shadow stored definitions before hiding
   * them from Portal.
   */
  localOnlyProjectPipelines: z
    .array(CorePipelineWorktreeLocalOnlyProjectSchema)
    .optional(),
});

export const CorePipelineWorktreeGetParamsSchema = z.strictObject({
  projectId: id,
  worktreeId: id.optional(),
  pipelineId: id,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CorePipelineWorktreeGetResultSchema = z.looseObject({
  worktreeId: id,
  pipelineId: id,
  source: z.enum(['bundled', 'user', 'project']),
  content: z.looseObject({}),
  document: z.string(),
});

export const CORE_PIPELINE_EXECUTION_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.pipeline.execution.advisor.get': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: CorePipelineExecutionGetParamsSchema,
      result: CorePipelineAdvisorGetResultSchema,
      error: CorePipelineExecutionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_EXECUTION_GRANTS.read],
    }),
    'core.pipeline.execution.advisor.list': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: CorePipelineAdvisorListParamsSchema,
      result: CorePipelineAdvisorListResultSchema,
      error: CorePipelineExecutionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_EXECUTION_GRANTS.read],
    }),
    'core.pipeline.execution.get': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: CorePipelineExecutionGetParamsSchema,
      result: CorePipelineExecutionGetResultSchema,
      error: CorePipelineExecutionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_EXECUTION_GRANTS.read],
    }),
    'core.pipeline.execution.list': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: CorePipelineExecutionListParamsSchema,
      result: CorePipelineExecutionListResultSchema,
      error: CorePipelineExecutionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_EXECUTION_GRANTS.read],
    }),
    'core.pipeline.execution.report.read': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: CorePipelineExecutionReportReadParamsSchema,
      result: CorePipelineExecutionReportReadResultSchema,
      error: CorePipelineExecutionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_EXECUTION_GRANTS.read],
    }),
    'core.pipeline.execution.log.read': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: CorePipelineExecutionLogReadParamsSchema,
      result: CorePipelineExecutionLogReadResultSchema,
      error: CorePipelineExecutionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_EXECUTION_GRANTS.read],
    }),
    'core.pipeline.execution.queued.list': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: CorePipelineExecutionQueuedListParamsSchema,
      result: CorePipelineExecutionQueuedListResultSchema,
      error: CorePipelineExecutionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_EXECUTION_GRANTS.read],
    }),
    'core.pipeline.history.get': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: CorePipelineHistoryGetParamsSchema,
      result: CorePipelineHistoryGetResultSchema,
      error: CorePipelineExecutionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_EXECUTION_GRANTS.read],
    }),
    'core.pipeline.worktree.execution.list': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: CorePipelineWorktreeExecutionListParamsSchema,
      result: CorePipelineWorktreeExecutionListResultSchema,
      error: CorePipelineExecutionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_EXECUTION_GRANTS.read],
    }),
    'core.pipeline.worktree.execution.get': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: CorePipelineWorktreeExecutionGetParamsSchema,
      result: CorePipelineWorktreeExecutionGetResultSchema,
      error: CorePipelineExecutionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_EXECUTION_GRANTS.read],
    }),
    'core.pipeline.worktree.list': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: CorePipelineWorktreeListParamsSchema,
      result: CorePipelineWorktreeListResultSchema,
      error: CorePipelineExecutionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_EXECUTION_GRANTS.read],
    }),
    'core.pipeline.worktree.get': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: CorePipelineWorktreeGetParamsSchema,
      result: CorePipelineWorktreeGetResultSchema,
      error: CorePipelineExecutionQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_EXECUTION_GRANTS.read],
    }),
  });

// The ledger owner decides whether the start already won. Peers that can
// change execution visibility cannot cancel work in the desktop hook queue.
export const CORE_PIPELINE_QUEUE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pipeline.execution.queued.cancel': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: z.strictObject({ operationId: id, queueId: id }),
      result: z.strictObject({ cancelled: z.boolean() }),
      error: CorePipelineExecutionInstructionErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [OPERATION_LEDGER_GRANTS.owner],
    }),
  });

export const CORE_PIPELINE_EXECUTION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pipeline.execution.setHidden': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: CorePipelineExecutionSetHiddenParamsSchema,
      result: CorePipelineExecutionSetHiddenResultSchema,
      error: CorePipelineExecutionInstructionErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [PIPELINE_EXECUTION_GRANTS.write],
    }),
  });

export type CorePipelineExecutionGetParams = z.output<
  typeof CorePipelineExecutionGetParamsSchema
>;
export type CorePipelineExecutionGetResult = z.output<
  typeof CorePipelineExecutionGetResultSchema
>;
export type CorePipelineExecutionListParams = z.output<
  typeof CorePipelineExecutionListParamsSchema
>;
export type CorePipelineExecutionListResult = z.output<
  typeof CorePipelineExecutionListResultSchema
>;
export type CorePipelineExecutionSetHiddenParams = z.output<
  typeof CorePipelineExecutionSetHiddenParamsSchema
>;
export type CorePipelineExecutionSetHiddenResult = z.output<
  typeof CorePipelineExecutionSetHiddenResultSchema
>;
export type CorePipelineExecutionReportKind = z.output<
  typeof CorePipelineExecutionReportKindSchema
>;
export type CorePipelineExecutionReportReadParams = z.output<
  typeof CorePipelineExecutionReportReadParamsSchema
>;
export type CorePipelineExecutionReportReadResult = z.output<
  typeof CorePipelineExecutionReportReadResultSchema
>;
export type CorePipelineExecutionLogLocator = z.output<
  typeof CorePipelineExecutionLogLocatorSchema
>;
export type CorePipelineExecutionLogReadParams = z.output<
  typeof CorePipelineExecutionLogReadParamsSchema
>;
export type CorePipelineExecutionLogReadResult = z.output<
  typeof CorePipelineExecutionLogReadResultSchema
>;
export type CorePipelineExecutionQueuedListParams = z.output<
  typeof CorePipelineExecutionQueuedListParamsSchema
>;
export type CorePipelineExecutionQueuedListResult = z.output<
  typeof CorePipelineExecutionQueuedListResultSchema
>;
export type CorePipelineHistoryGetParams = z.output<
  typeof CorePipelineHistoryGetParamsSchema
>;
export type CorePipelineHistoryGetResult = z.output<
  typeof CorePipelineHistoryGetResultSchema
>;
export type CorePipelineWorktreeExecutionListParams = z.output<
  typeof CorePipelineWorktreeExecutionListParamsSchema
>;
export type CorePipelineWorktreeExecutionListResult = z.output<
  typeof CorePipelineWorktreeExecutionListResultSchema
>;
export type CorePipelineWorktreeExecutionGetParams = z.output<
  typeof CorePipelineWorktreeExecutionGetParamsSchema
>;
export type CorePipelineWorktreeExecutionGetResult = z.output<
  typeof CorePipelineWorktreeExecutionGetResultSchema
>;
export type CorePipelineWorktreeListParams = z.output<
  typeof CorePipelineWorktreeListParamsSchema
>;
export type CorePipelineWorktreeListItem = z.output<
  typeof CorePipelineWorktreeListItemSchema
>;
export type CorePipelineWorktreeListResult = z.output<
  typeof CorePipelineWorktreeListResultSchema
>;
export type CorePipelineWorktreeGetParams = z.output<
  typeof CorePipelineWorktreeGetParamsSchema
>;
export type CorePipelineWorktreeGetResult = z.output<
  typeof CorePipelineWorktreeGetResultSchema
>;
export type CorePipelineExecutionState = z.output<
  typeof CorePipelineExecutionStateSchema
>;
export type CorePipelineExecutionSummary = z.output<
  typeof CorePipelineExecutionSummarySchema
>;
export type CorePipelineHistoryView = z.output<
  typeof CorePipelineHistoryViewSchema
>;
export type CorePipelineQueuedEntry = z.output<
  typeof CorePipelineQueuedEntrySchema
>;
