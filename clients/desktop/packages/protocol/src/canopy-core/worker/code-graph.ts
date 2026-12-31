import { z } from 'zod';

import { CanopyQueryRequestMetadataSchema } from '../common';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';

export const WORKER_CODE_GRAPH_GRANTS = {
  read: 'worker.codeGraph.read',
  write: 'worker.codeGraph.write',
} as const;

const id = z.string().min(1).max(512);
const timestamp = z.iso.datetime({ offset: true });
const label = z.string().max(512);

export const WORKER_CODE_GRAPH_QUEUE_MAX_ITEMS = 1_000;

export const WORKER_CODE_GRAPH_BUILD_PRIORITIES = [
  'agent',
  'first-build',
  'worktree',
  'maintenance',
] as const;

export const WorkerCodeGraphQueueItemSchema = z.strictObject({
  queueItemId: id,
  graphScope: z.enum(['worktree', 'workspace_base']),
  workspaceIds: z.array(id).max(WORKER_CODE_GRAPH_QUEUE_MAX_ITEMS),
  worktreeId: id.nullable(),
  repositoryId: id.nullable(),
  workspaceLabel: label.nullable(),
  label: label.nullable(),
  trigger: z.string().min(1).max(128),
  priority: z.enum(WORKER_CODE_GRAPH_BUILD_PRIORITIES),
  state: z.enum(['queued', 'running']),
  reorderable: z.boolean(),
  enqueuedAt: timestamp,
  startedAt: timestamp.nullable(),
  timing: z.strictObject({
    queueWaitMs: z.number().int().min(0),
    runningMs: z.number().int().min(0).nullable(),
  }),
});

export const WorkerCodeGraphBuildQueueSchema = z.strictObject({
  revision: z.number().int().min(0),
  items: z
    .array(WorkerCodeGraphQueueItemSchema)
    .max(WORKER_CODE_GRAPH_QUEUE_MAX_ITEMS),
});

export const WorkerCodeGraphBuildQueueGetParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const WorkerCodeGraphBuildQueueUpdateParamsSchema = z.strictObject({
  expectedRevision: z.number().int().min(0),
  orderedQueueItemIds: z.array(id).max(WORKER_CODE_GRAPH_QUEUE_MAX_ITEMS),
});

export const WorkerCodeGraphBuildCancelParamsSchema = z.strictObject({
  queueItemId: id,
});

export const WorkerCodeGraphBuildCancelResultSchema = z.strictObject({
  queueItemId: id,
  canceledState: z.enum(['queued', 'running']),
});

export const WorkerCodeGraphBuildQueueQueryErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(['worker.codeGraph.queueUnavailable']).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WorkerCodeGraphBuildQueueUpdateErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'worker.codeGraph.queueChanged',
        'worker.codeGraph.queueOrderInvalid',
        'worker.codeGraph.queueUnavailable',
        'worker.codeGraph.idempotencyKeyReused',
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const WorkerCodeGraphBuildCancelErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'worker.codeGraph.queueItemNotFound',
        'worker.codeGraph.queueUnavailable',
        'worker.codeGraph.idempotencyKeyReused',
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const WorkerCodeGraphBuildsCancelParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
});

export const WorkerCodeGraphBuildsCancelResultSchema = z.strictObject({
  canceled: z.number().int().min(0),
});

export const WorkerCodeGraphBuildsCancelErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'worker.codeGraph.queueUnavailable',
        'worker.codeGraph.idempotencyKeyReused',
      ])
      .optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });

export const WORKER_CODE_GRAPH_BUILD_MODES = [
  'incremental',
  'verified',
  'full',
  'seed',
] as const;

export const WORKER_CODE_GRAPH_BACKGROUND_TRIGGERS = [
  'worktree-created',
  'refresh',
  'summary-repair',
] as const;

export const WorkerCodeGraphBackgroundBuildSchema = z.strictObject({
  trigger: z.enum(WORKER_CODE_GRAPH_BACKGROUND_TRIGGERS),
  observedFingerprint: z
    .strictObject({
      value: z.string().min(1).max(512),
      observedMs: z.number().int().min(0),
    })
    .optional(),
});

export const WorkerCodeGraphBaseMaintenanceSchema = z.discriminatedUnion(
  'trigger',
  [
    z.strictObject({ trigger: z.literal('maintenance') }),
    z.strictObject({ trigger: z.literal('summary-repair'), repoId: id }),
  ],
);

export const WorkerCodeGraphBuildParamsSchema = z.strictObject({
  graphScope: z.discriminatedUnion('kind', [
    z
      .strictObject({
        kind: z.literal('worktree'),
        workspaceId: id,
        worktreeId: id,
        mode: z.enum(WORKER_CODE_GRAPH_BUILD_MODES),
        requestedBy: z.enum(['user', 'agent']).optional(),
        background: WorkerCodeGraphBackgroundBuildSchema.optional(),
        seedFrom: id.optional(),
      })
      .refine(
        (scope) =>
          scope.background === undefined || scope.requestedBy === undefined,
        {
          message: 'A background build is not requested by a person or agent.',
          path: ['background'],
        },
      ),
    z.strictObject({
      kind: z.literal('workspace_base'),
      workspaceId: id,
      background: WorkerCodeGraphBaseMaintenanceSchema.optional(),
    }),
  ]),
});

const count = z.number().int().min(0);

const milliseconds = z.number().min(0);

export const WORKER_CODE_GRAPH_GENERATION_TRIGGERS = [
  'worktree-created',
  'refresh',
  'tool-request',
  'manual',
] as const;

export const WORKER_CODE_GRAPH_GENERATION_STAGES = [
  'preflight',
  'seed-preparation',
  'worker-build',
] as const;

export const WORKER_CODE_GRAPH_GENERATION_FAILURE_REASONS = [
  'timeout',
  'canceled',
  'unavailable',
  'worker-exit',
  'spawn-failed',
  'post-failed',
  'malformed-response',
  'worker-response',
  'unknown',
] as const;

export const WORKER_CODE_GRAPH_GENERATION_DIAGNOSTIC_FAILURE_REASONS = [
  ...WORKER_CODE_GRAPH_GENERATION_FAILURE_REASONS,
  'queue-timeout',
  'execution-timeout',
  'busy',
  'invalid-response',
  'database-error',
] as const;

export const WorkerCodeGraphResolverTimingsSchema = z.strictObject({
  resetMs: milliseconds,
  importsMs: milliseconds,
  configExtendsMs: milliseconds,
  docLinksMs: milliseconds,
  ipcMs: milliseconds,
  workflowActionsMs: milliseconds,
  callsMs: milliseconds,
  testsMs: milliseconds,
});

export const WorkerCodeGraphBuildTimingsSchema = z.strictObject({
  queueWaitMs: milliseconds.optional(),
  fingerprintMs: milliseconds.optional(),
  seedCopyMs: milliseconds.optional(),
  fusionMs: milliseconds.optional(),
  prepareMs: milliseconds,
  scanMs: milliseconds,
  hashMs: milliseconds,
  parseMs: milliseconds,
  resolveMs: WorkerCodeGraphResolverTimingsSchema.optional(),
  ftsMs: milliseconds.optional(),
  derivedMs: milliseconds.optional(),
  diagnosticsMs: milliseconds,
  commitMs: milliseconds,
  finalizeMs: milliseconds.optional(),
  rowsWritten: count,
  walStartBytes: count.optional(),
  peakWalBytes: count.optional(),
  peakRssBytes: count.optional(),
  timeToFirstGraphMs: milliseconds.optional(),
});

const telemetryValue = z.union([z.string().max(128), z.number(), z.boolean()]);

export const WORKER_CODE_GRAPH_GENERATION_REPORT_CAPABILITY =
  'worker.codeGraph.generationReport';

export const WorkerCodeGraphGenerationReportSchema = z.strictObject({
  trigger: z.enum(WORKER_CODE_GRAPH_GENERATION_TRIGGERS),
  outcome: z.enum(['success', 'failure']),
  repositoryCount: count.nullable(),
  totalMs: milliseconds,
  telemetry: z
    .record(z.string().regex(/^[a-z][a-z_]{0,63}$/), telemetryValue)
    .refine((context) => Object.keys(context).length <= 64, {
      message: 'At most 64 telemetry values.',
    }),
  failure: z
    .strictObject({
      stage: z.enum(WORKER_CODE_GRAPH_GENERATION_STAGES),
      reason: z.enum(WORKER_CODE_GRAPH_GENERATION_FAILURE_REASONS),
    })
    .nullable(),
  diagnostic: z.strictObject({
    outcome: z.enum(['success', 'failure', 'deferred']),
    failureStage: z.enum(WORKER_CODE_GRAPH_GENERATION_STAGES).optional(),
    failureReason: z
      .enum(WORKER_CODE_GRAPH_GENERATION_DIAGNOSTIC_FAILURE_REASONS)
      .optional(),
    attemptId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,64}$/)
      .optional(),
    queuePriority: z.enum(['agent', 'first-build', 'worktree']).optional(),
    totalMs: milliseconds,
    filesScanned: count.optional(),
    filesParsed: count.optional(),
    factsChanged: z.boolean().optional(),
    queueWaitMs: milliseconds.optional(),
    timings: WorkerCodeGraphBuildTimingsSchema.optional(),
    endFingerprintMs: milliseconds.optional(),
    fingerprintPersistMs: milliseconds.optional(),
    fingerprintPersistOutcome: z
      .enum(['persisted', 'unstable', 'busy', 'error'])
      .optional(),
  }),
});

export const WORKER_CODE_GRAPH_BUILD_WARNING_LIMITS = {
  diagnostics: 1_024,
  derivedWarnings: 1_000,
  entryIdLength: 512,
  messageLength: 4_096,
} as const;

export const WorkerCodeGraphBuildResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('worktree'),
    filesScanned: count,
    filesParsed: count,
    filesUnchanged: count,
    filesSkipped: count,
    filesRemoved: count,
    parseFailures: count,
    symbolCount: count,
    edgeCount: count,
    durationMs: count,
    lastBuildAt: timestamp.nullable(),
    derivedPending: z.boolean(),
    customLanguageDiagnostics: z
      .array(
        z.strictObject({
          entryId: z
            .string()
            .max(WORKER_CODE_GRAPH_BUILD_WARNING_LIMITS.entryIdLength)
            .nullable(),
          message: z
            .string()
            .max(WORKER_CODE_GRAPH_BUILD_WARNING_LIMITS.messageLength),
        }),
      )
      .max(WORKER_CODE_GRAPH_BUILD_WARNING_LIMITS.diagnostics)
      .nullable(),
    derivedWarnings: z
      .array(
        z.string().max(WORKER_CODE_GRAPH_BUILD_WARNING_LIMITS.messageLength),
      )
      .max(WORKER_CODE_GRAPH_BUILD_WARNING_LIMITS.derivedWarnings)
      .nullable(),
    generation: WorkerCodeGraphGenerationReportSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('worktree_seed'),
    status: z.enum(['seeded', 'existing', 'no-compatible-source']),
    source: z.enum(['base-worktree', 'workspace-shadow']).optional(),
  }),
  z.strictObject({ kind: z.literal('worktree_repair'), active: z.boolean() }),
  z.strictObject({
    kind: z.literal('workspace_base'),
    repositories: z
      .array(
        z.strictObject({
          repositoryId: id,
          outcome: z.enum(['built', 'failed', 'timed_out', 'unavailable']),
        }),
      )
      .max(WORKER_CODE_GRAPH_QUEUE_MAX_ITEMS),
    startupEvents: z
      .array(
        z.strictObject({
          event: z.enum(['repo-started', 'worker-started']),
          mode: z.enum(['cold', 'incremental']).optional(),
        }),
      )
      .max(WORKER_CODE_GRAPH_QUEUE_MAX_ITEMS)
      .optional(),
  }),
]);

export const WORKER_CODE_GRAPH_BUILD_FAILURES = [
  'worker_exit',
  'spawn_failed',
  'post_failed',
  'malformed_response',
  'build_error',
  'internal',
] as const;

export const WorkerCodeGraphBuildFailureDetailsSchema = z.strictObject({
  failure: z.enum(WORKER_CODE_GRAPH_BUILD_FAILURES).optional(),
  generation: WorkerCodeGraphGenerationReportSchema.optional(),
});

export const WorkerCodeGraphBuildErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'worker.codeGraph.unavailable',
      'worker.codeGraph.graphScopeNotFound',
      'worker.codeGraph.queueUnavailable',
      'worker.codeGraph.buildFailed',
      'worker.codeGraph.buildTimedOut',
      'worker.codeGraph.buildCanceled',
      'worker.codeGraph.idempotencyKeyReused',
    ])
    .optional(),
  details: WorkerCodeGraphBuildFailureDetailsSchema.optional(),
  retry: CanopyKeyedRetryDirectiveSchema,
});

export type WorkerCodeGraphBuildParams = z.output<
  typeof WorkerCodeGraphBuildParamsSchema
>;
export type WorkerCodeGraphGenerationReport = z.output<
  typeof WorkerCodeGraphGenerationReportSchema
>;
export type WorkerCodeGraphBuildResult = z.output<
  typeof WorkerCodeGraphBuildResultSchema
>;
export type WorkerCodeGraphBackgroundBuild = z.output<
  typeof WorkerCodeGraphBackgroundBuildSchema
>;
export type WorkerCodeGraphBaseMaintenance = z.output<
  typeof WorkerCodeGraphBaseMaintenanceSchema
>;
export type WorkerCodeGraphBuildFailure =
  (typeof WORKER_CODE_GRAPH_BUILD_FAILURES)[number];

export type WorkerCodeGraphQueueItem = z.output<
  typeof WorkerCodeGraphQueueItemSchema
>;
export type WorkerCodeGraphBuildQueue = z.output<
  typeof WorkerCodeGraphBuildQueueSchema
>;
export type WorkerCodeGraphBuildQueueGetParams = z.output<
  typeof WorkerCodeGraphBuildQueueGetParamsSchema
>;
export type WorkerCodeGraphBuildQueueUpdateParams = z.output<
  typeof WorkerCodeGraphBuildQueueUpdateParamsSchema
>;
export type WorkerCodeGraphBuildCancelParams = z.output<
  typeof WorkerCodeGraphBuildCancelParamsSchema
>;
export type WorkerCodeGraphBuildCancelResult = z.output<
  typeof WorkerCodeGraphBuildCancelResultSchema
>;
export type WorkerCodeGraphBuildsCancelParams = z.output<
  typeof WorkerCodeGraphBuildsCancelParamsSchema
>;
export type WorkerCodeGraphBuildsCancelResult = z.output<
  typeof WorkerCodeGraphBuildsCancelResultSchema
>;
export type WorkerCodeGraphBuildPriority =
  (typeof WORKER_CODE_GRAPH_BUILD_PRIORITIES)[number];

export const WORKER_CODE_GRAPH_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'worker',
  {
    'worker.codeGraph.buildQueue.get': defineCanopyQuery({
      plane: 'worker',
      domain: 'codeGraph',
      version: 1,
      placement: 'target-selectable',
      params: WorkerCodeGraphBuildQueueGetParamsSchema,
      result: WorkerCodeGraphBuildQueueSchema,
      error: WorkerCodeGraphBuildQueueQueryErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_CODE_GRAPH_GRANTS.read],
    }),
  },
);

export const WORKER_CODE_GRAPH_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.codeGraph.buildQueue.update': defineCanopyInstruction({
      plane: 'worker',
      domain: 'codeGraph',
      version: 1,
      placement: 'target-selectable',
      params: WorkerCodeGraphBuildQueueUpdateParamsSchema,
      result: WorkerCodeGraphBuildQueueSchema,
      error: WorkerCodeGraphBuildQueueUpdateErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_CODE_GRAPH_GRANTS.write],
    }),
    'worker.codeGraph.build': defineCanopyInstruction({
      plane: 'worker',
      domain: 'codeGraph',
      version: 3,
      placement: 'target-selectable',
      params: WorkerCodeGraphBuildParamsSchema,
      result: WorkerCodeGraphBuildResultSchema,
      error: WorkerCodeGraphBuildErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_CODE_GRAPH_GRANTS.write],
    }),
    'worker.codeGraph.build.cancel': defineCanopyInstruction({
      plane: 'worker',
      domain: 'codeGraph',
      version: 1,
      placement: 'target-selectable',
      params: WorkerCodeGraphBuildCancelParamsSchema,
      result: WorkerCodeGraphBuildCancelResultSchema,
      error: WorkerCodeGraphBuildCancelErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_CODE_GRAPH_GRANTS.write],
    }),
    'worker.codeGraph.builds.cancel': defineCanopyInstruction({
      plane: 'worker',
      domain: 'codeGraph',
      version: 1,
      placement: 'target-selectable',
      params: WorkerCodeGraphBuildsCancelParamsSchema,
      result: WorkerCodeGraphBuildsCancelResultSchema,
      error: WorkerCodeGraphBuildsCancelErrorSchema,
      idempotency: 'keyed',
      requiredGrants: [WORKER_CODE_GRAPH_GRANTS.write],
    }),
  });

export const WorkerCodeGraphBuildQueueEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});
export const WorkerCodeGraphBuildQueueEventsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});
export const WorkerCodeGraphBuildQueueEventsItemSchema = z.strictObject({
  queue: WorkerCodeGraphBuildQueueSchema,
});
export const WorkerCodeGraphBuildQueueEventsEndSchema =
  CanopyStreamEndSchema.extend({
    error: WorkerCodeGraphBuildQueueQueryErrorSchema.nullable(),
  });
export type WorkerCodeGraphBuildQueueEventsItem = z.output<
  typeof WorkerCodeGraphBuildQueueEventsItemSchema
>;

export const WORKER_CODE_GRAPH_BUILD_STATUSES = ['building', 'idle'] as const;
export const WorkerCodeGraphEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});
export const WorkerCodeGraphEventsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});
export const WorkerCodeGraphEventsItemSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  status: z.enum(WORKER_CODE_GRAPH_BUILD_STATUSES),
});
export const WorkerCodeGraphEventsEndSchema = CanopyStreamEndSchema.extend({
  error: WorkerCodeGraphBuildQueueQueryErrorSchema.nullable(),
});
export type WorkerCodeGraphEventsItem = z.output<
  typeof WorkerCodeGraphEventsItemSchema
>;

export const WORKER_CODE_GRAPH_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'worker',
  {
    'worker.codeGraph.buildQueue.events': defineCanopyStream({
      plane: 'worker',
      domain: 'codeGraph',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'inherent',
      requiredGrants: [WORKER_CODE_GRAPH_GRANTS.read],
      params: WorkerCodeGraphBuildQueueEventsParamsSchema,
      openResult: WorkerCodeGraphBuildQueueEventsOpenResultSchema,
      item: WorkerCodeGraphBuildQueueEventsItemSchema,
      end: WorkerCodeGraphBuildQueueEventsEndSchema,
      error: WorkerCodeGraphBuildQueueQueryErrorSchema,
    }),
    'worker.codeGraph.events': defineCanopyStream({
      plane: 'worker',
      domain: 'codeGraph',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'inherent',
      requiredGrants: [WORKER_CODE_GRAPH_GRANTS.read],
      params: WorkerCodeGraphEventsParamsSchema,
      openResult: WorkerCodeGraphEventsOpenResultSchema,
      item: WorkerCodeGraphEventsItemSchema,
      end: WorkerCodeGraphEventsEndSchema,
      error: WorkerCodeGraphBuildQueueQueryErrorSchema,
    }),
  },
);
